use super::*;
use crate::ipc::{Failure, Kind, tests::with_profile};
use crate::profile::Profile;
use std::num::NonZeroU64;
const WAIT: Duration = Duration::from_secs(4);
const PROXY: &str = "127.0.0.1:11080";
fn player(worker: Worker, root: &Path, tuning: Tuning) -> Playing {
    Playing {
        id: 125,
        worker: Some(worker),
        tuning,
        proxy: PROXY.into(),
        root: root.into(),
        owner: 42,
        row: json!({}),
        last: Instant::now(),
        block: Some((0, vec![42])),
        source: None,
        meter: None,
    }
}
fn empty() -> Session {
    Session {
        player: None,
        queue: None,
        idle: None,
        readers: None,
        hints: None,
        recent: None,
        acquired: None,
        exclusive: false,
    }
}
fn status(w: &mut Worker) -> Value {
    let id = w.send(json!({"method":"status"}), WAIT).unwrap();
    let e = w.receive().unwrap();
    assert_eq!(e.id, id);
    e.data
}
#[test]
fn recent_browse_transport_expires_yields_and_never_rebinds() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let lock = || Profile::acquire(root, NonZeroU64::MIN);
    for (owner, folder, proxy) in [
        (43, root, PROXY),
        (42, Path::new("elsewhere"), PROXY),
        (42, root, ""),
    ] {
        let mut s = empty();
        let mut w = with_profile(lock().unwrap(), "shared");
        assert!(!s.retain_recent(&w, 42, root, PROXY, Instant::now()));
        assert!(s.existing(42, root, PROXY).unwrap().is_none());
        assert!(s.retain_recent(&w, 42, root, PROXY, Instant::now()));
        let pid = status(&mut w);
        drop(w);
        assert_eq!(
            status(&mut s.existing(42, root, PROXY).unwrap().unwrap().0),
            pid
        );
        assert!(s.existing(owner, folder, proxy).unwrap().is_none());
        assert!(lock().is_ok());
    }
    for release in 0..4 {
        let session = Mutex::new(empty());
        let mut s = session.lock().unwrap();
        let w = with_profile(lock().unwrap(), "shared");
        s.existing(42, root, PROXY).unwrap();
        assert!(s.retain_recent(&w, 42, root, PROXY, Instant::now()));
        drop(w);
        match release {
            0 => {
                s.recent.as_mut().unwrap().1 = Instant::now();
                assert!(s.existing(42, root, PROXY).unwrap().is_none());
            }
            1 => {
                s.handoff().unwrap();
            }
            2 => {
                drop(s);
                standalone_in(&session, || {
                    assert!(lock().is_ok());
                    Ok(())
                })
                .unwrap();
            }
            _ => {
                let (new, _, _) = s
                    .start(42, root, PROXY, Tuning::new(8, 0).unwrap(), || {
                        Ok((with_profile(lock().unwrap(), "shared"), root.into(), 42))
                    })
                    .unwrap();
                drop(new);
                s.end();
            }
        }
        assert!(lock().is_ok());
    }
}

#[test]
fn pending_range_survives_close_without_keeping_player_or_stealing_acquisition() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let launch = with_profile(Profile::acquire(root, NonZeroU64::MIN).unwrap(), "shared");
    let session = Mutex::new(empty());
    let (pin, mut reader) = {
        let mut s = session.lock().unwrap();
        s.player = Some(player(launch, root, Tuning::default()));
        s.existing(42, root, PROXY).unwrap();
        ReadGuard::playback(&session, &mut s, 125).unwrap()
    };
    let pending = reader.send(json!({"method":"status"}), WAIT).unwrap();
    let mut next = {
        let mut s = session.try_lock().unwrap();
        s.player = None;
        assert!(s.acquired.is_some());
        assert!(ReadGuard::playback(&session, &mut s, 125).is_err());
        assert!(s.handoff().is_err());
        s.existing(42, root, PROXY).unwrap().unwrap().0
    };
    assert!(status(&mut next)["pid"].is_number());
    assert_eq!(reader.receive().unwrap().id, pending);
    drop(reader);
    drop(pin);
    assert!(session.lock().unwrap().readers.is_none());
}

#[test]
fn video_and_metadata_during_four_downloads_both_orders() {
    for play_first in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let acquire = || Profile::acquire(root, NonZeroU64::MIN);
        let launch = || with_profile(acquire().unwrap(), "shared");
        let mut s = empty();
        let tuning = Tuning::new(8, 0).unwrap();
        if play_first {
            s.player = Some(player(launch(), root, tuning));
        }
        let (mut queue, _, _) = s
            .start(42, root, PROXY, tuning, || {
                assert!(!play_first, "do not replace a compatible engine");
                Ok((launch(), root.into(), 42))
            })
            .unwrap();
        let pid = status(&mut queue);
        assert!(acquire().is_err());
        for (owner, path, proxy) in [
            (43, root, PROXY),
            (42, root, "127.0.0.1:7890"),
            (42, Path::new("another"), PROXY),
        ] {
            assert!(s.existing(owner, path, proxy).is_err());
        }
        let mut jobs = vec![];
        let mut submit = |q: &mut Worker| {
            (0..4).for_each(|_| jobs.push(q.send(json!({"method":"download"}), WAIT).unwrap()))
        };
        if !play_first {
            submit(&mut queue);
            let (client, applied) = s.existing(42, root, PROXY).unwrap().unwrap();
            assert_eq!(applied, tuning);
            s.player = Some(player(client, root, applied));
        }
        let (mut metadata, _) = s.existing(42, root, PROXY).unwrap().unwrap();
        let video = s.player.as_mut().unwrap().worker.as_mut().unwrap();
        let read = video.send(json!({"method":"video_part"}), WAIT).unwrap();
        if play_first {
            submit(&mut queue);
        }
        assert_eq!(video.cancel(jobs[1], WAIT), Err(Failure::InvalidRequest));
        // Intentionally do not drain the 96 download samples yet. A full queue
        // inbox must not prevent either independent read from completing.
        let group = metadata.send(json!({"method":"dialogs"}), WAIT).unwrap();
        let frame = video.receive().unwrap();
        assert_eq!(
            (frame.id, frame.data["data"].as_str()),
            (read, Some("AQID"))
        );
        assert_eq!(metadata.receive().unwrap().id, group);
        drop(metadata);
        if play_first {
            s.player = None;
        }
        let cancel = queue.cancel(jobs[1], WAIT).unwrap();
        let mut done = vec![];
        while done.len() < 5 {
            let e = queue.receive().unwrap();
            if e.kind == Kind::Progress {
                assert_eq!(e.id, jobs[0]);
                continue;
            }
            done.push((e.id, e.data));
        }
        assert_eq!(
            done,
            [
                (jobs[3], json!(4)),
                (jobs[2], json!(3)),
                (jobs[0], json!(1)),
                (jobs[1], json!("cancelled")),
                (cancel, json!({"accepted":true}))
            ]
        );
        assert_eq!(pid, status(&mut queue));
        drop(queue);
        s.end();
        if let Some(mut p) = s.player.take() {
            assert!(acquire().is_err());
            assert_eq!(pid, status(p.worker.as_mut().unwrap()));
        }
        assert!(acquire().is_ok());
    }
}
#[test]
fn retune_or_reconnect_preserves_stream_not_old_blocks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let launch = || with_profile(Profile::acquire(root, NonZeroU64::MIN).unwrap(), "shared");
    let mut s = empty();
    s.player = Some(player(launch(), root, Default::default()));
    let new = Tuning::new(5, 0).unwrap();
    assert!(s.start(42, root, PROXY, new, || Err(NETWORK)).is_err());
    assert!(s.queue.is_none());
    let (mut q, _, _) = s
        .start(42, root, PROXY, new, || Ok((launch(), root.into(), 42)))
        .unwrap();
    let p = s.player.as_mut().unwrap();
    assert_eq!(p.id, 125);
    assert_eq!(p.tuning, new);
    assert!(p.block.is_none());
    assert_eq!(status(&mut q), status(p.worker.as_mut().unwrap()));
    q.send(json!({"method":"download"}), WAIT).unwrap();
    drop(q);
    s.end();
    assert!(s.player.as_ref().unwrap().worker.is_none());
    let (mut fresh, _, _) = s
        .start(42, root, PROXY, new, || Ok((launch(), root.into(), 42)))
        .unwrap();
    assert_eq!(
        status(&mut fresh),
        status(s.player.as_mut().unwrap().worker.as_mut().unwrap())
    );
}

#[test]
fn idle_profile_is_visible_to_foreground() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let acquire = || Profile::acquire(root, NonZeroU64::MIN);
    let session = Mutex::new(empty());
    assert!(
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .is_none()
    );
    let registration;
    let mut history = {
        let worker = with_profile(acquire().unwrap(), "shared");
        registration = IdleGuard::register(&session, &worker, 42, root, PROXY).unwrap();
        worker.fork()
    };
    assert!(acquire().is_err());
    let (mut foreground, tuning) = session
        .lock()
        .unwrap()
        .existing(42, root, PROXY)
        .unwrap()
        .expect("foreground cannot reconnect while history owns Profile");
    assert_eq!(tuning, Tuning::default());
    assert_eq!(status(&mut history), status(&mut foreground));
    let pending = history.send(json!({"method":"status"}), WAIT).unwrap();
    let pid = status(&mut foreground);
    let reply = history.receive().unwrap();
    assert_eq!((reply.id, reply.data), (pending, pid));
    drop(history);
    drop(registration);
    assert!(
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .is_none()
    );
    assert!(acquire().is_err());
    assert!(status(&mut foreground)["pid"].is_number());
    drop(foreground);
    assert!(acquire().is_ok());
}

#[test]
fn idle_preserves_context_when_queue_or_player_ends() {
    for queue in [false, true] {
        for end_first in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let acquire = || Profile::acquire(root, NonZeroU64::MIN);
            let tuning = Tuning::new(8, 0).unwrap();
            let mut state = empty();
            let worker = with_profile(acquire().unwrap(), "shared");
            if queue {
                drop(
                    state
                        .start(42, root, PROXY, tuning, || Ok((worker, root.into(), 42)))
                        .unwrap(),
                );
            } else {
                state.player = Some(player(worker, root, tuning));
            }
            let (mut history, _) = state.existing(42, root, PROXY).unwrap().unwrap();
            let session = Mutex::new(state);
            let end = || {
                let mut s = session.lock().unwrap();
                if queue {
                    s.end();
                } else {
                    s.player = None;
                }
            };
            if end_first {
                end();
            }
            for (owner, path, proxy) in [
                (43, root, PROXY),
                (42, Path::new("another"), PROXY),
                (42, root, "127.0.0.1:7890"),
            ] {
                assert_eq!(
                    IdleGuard::register(&session, &history, owner, path, proxy).err(),
                    Some(CHANGED)
                );
            }
            let guard = IdleGuard::register(&session, &history, 42, root, PROXY).unwrap();
            if !end_first {
                end();
            }
            let (mut q, _, _) = session
                .lock()
                .unwrap()
                .start(42, root, PROXY, tuning, || panic!("must reuse idle fork"))
                .unwrap();
            assert_eq!(status(&mut history), status(&mut q));
            drop(history);
            drop(guard);
            drop(q);
            assert!(acquire().is_err(), "queue must still own Profile");
            let mut state = session.lock().unwrap();
            assert_eq!(state.existing(42, root, PROXY).unwrap().unwrap().1, tuning);
            state.end();
            assert!(acquire().is_ok());
        }
    }
}

#[test]
fn idle_conflicts_leave_player_intact_until_retry() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let launch = || with_profile(Profile::acquire(root, NonZeroU64::MIN).unwrap(), "shared");
    let session = Mutex::new(empty());
    let mut worker = launch();
    let pid = status(&mut worker);
    assert_eq!(
        IdleGuard::register(&session, &worker, 42, root, PROXY).err(),
        Some(CHANGED)
    );
    assert!(
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .is_none()
    );
    let guard = IdleGuard::register(&session, &worker, 42, root, PROXY).unwrap();
    assert_eq!(
        IdleGuard::register(&session, &worker, 42, root, PROXY).err(),
        Some(IDLE_BUSY)
    );
    drop(worker);
    let new = Tuning::new(7, 0).unwrap();
    {
        let mut state = session.lock().unwrap();
        for (owner, path, proxy) in [
            (43, root, PROXY),
            (42, Path::new("another"), PROXY),
            (42, root, ""),
        ] {
            assert_eq!(state.existing(owner, path, proxy).err(), Some(CHANGED));
        }
        let (w, t) = state.existing(42, root, PROXY).unwrap().unwrap();
        state.player = Some(player(w, root, t));
        assert_eq!(state.handoff(), Err(IDLE_BUSY));
        assert_eq!(
            state
                .start(42, root, PROXY, new, || panic!("retune while busy"))
                .err(),
            Some(IDLE_BUSY)
        );
        assert!(!state.exclusive && state.queue.is_none());
        let p = state.player.as_mut().unwrap();
        assert_eq!(p.block, Some((0, vec![42])));
        assert_eq!(pid, status(p.worker.as_mut().unwrap()));
    }
    drop(guard);
    let mut state = session.lock().unwrap();
    assert_eq!(
        pid,
        status(state.player.as_mut().unwrap().worker.as_mut().unwrap())
    );
    drop(
        state
            .start(42, root, PROXY, new, || Ok((launch(), root.into(), 42)))
            .unwrap(),
    );
    assert!(state.player.as_ref().unwrap().block.is_none());
    state.end();
    state.handoff().unwrap();
    assert!(state.existing(42, root, PROXY).is_err());
    drop(state);
    let other = launch();
    assert_eq!(
        IdleGuard::register(&session, &other, 42, root, PROXY).err(),
        Some("账号正在交接，请稍后重试")
    );
    assert!(session.lock().unwrap().exclusive);
}

#[test]
fn idle_disconnect_reports_network_and_keeps_profile_until_drop() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let acquire = || Profile::acquire(root, NonZeroU64::MIN);
    let session = Mutex::new(empty());
    let mut worker = with_profile(acquire().unwrap(), "shared");
    assert!(
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .is_none()
    );
    let guard = IdleGuard::register(&session, &worker, 42, root, PROXY).unwrap();
    let disconnected = worker.fork();
    worker.send(json!({"method":"download"}), WAIT).unwrap();
    drop(worker); // an abandoned exchange disconnects the mock transport
    assert_eq!(
        session.lock().unwrap().existing(42, root, PROXY).err(),
        Some(NETWORK)
    );
    drop(guard);
    assert_eq!(
        IdleGuard::register(&session, &disconnected, 42, root, PROXY).err(),
        Some(NETWORK)
    );
    assert!(acquire().is_err());
    drop(disconnected);
    assert!(acquire().is_ok());
}

#[test]
fn overlapping_batches_pin_the_same_profile_until_both_inboxes_exit() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let acquire = || Profile::acquire(root, NonZeroU64::MIN);
    let session = Mutex::new(empty());
    assert!(
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .is_none()
    );
    let mut first = with_profile(acquire().unwrap(), "coverWave");
    let pid = status(&mut first);
    let a = ReadGuard::register(&session, &first, 42, root, PROXY).unwrap();
    let (mut second, _) = session
        .lock()
        .unwrap()
        .existing(42, root, PROXY)
        .unwrap()
        .unwrap();
    let b = ReadGuard::register(&session, &second, 42, root, PROXY).unwrap();
    assert_eq!(session.lock().unwrap().readers.as_ref().unwrap().1, 2);
    assert!(session.lock().unwrap().existing(43, root, PROXY).is_err());
    assert_eq!(session.lock().unwrap().handoff(), Err(IDLE_BUSY));
    let mut forks = [first.fork(), first.fork(), second.fork(), second.fork()];
    let mut n = 0;
    let ids=forks.each_mut().map(|w|{
        n+=1;
        w.send(json!({"method":"media_cover","message_id":n,"media_id":format!("document:{n}"),"peer":"-1","size":3}),WAIT).unwrap()
    });
    assert!(ids.windows(2).all(|p| p[1] > p[0]));
    for i in (0..4).rev() {
        let event = forks[i].receive().unwrap();
        assert_eq!(event.id, ids[i]);
        assert_eq!(event.data, json!({"n":i+1,"peak":4,"pid":pid["pid"]}));
    }
    drop(forks);
    drop(first);
    drop(a);
    assert!(acquire().is_err());
    assert_eq!(session.lock().unwrap().readers.as_ref().unwrap().1, 1);
    assert_eq!(status(&mut second), pid);
    let (mut idle, _) = session
        .lock()
        .unwrap()
        .existing(42, root, PROXY)
        .unwrap()
        .unwrap();
    let idle_guard = IdleGuard::register(&session, &idle, 42, root, PROXY).unwrap();
    drop(second);
    drop(b);
    assert!(session.lock().unwrap().readers.is_none());
    assert_eq!(status(&mut idle), pid);
    drop(idle);
    drop(idle_guard);
    assert!(acquire().is_ok());
    println!(
        "FIXTURE T3 A4 real Profile one process two batches, four submitted inboxes drained 4/3/2/1; pins 2→1→0; idle still works, final lock released"
    );
}

#[path = "hints/tests.rs"]
mod hint_cases;
