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
    }
}
fn empty() -> Session {
    Session {
        player: None,
        queue: None,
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
