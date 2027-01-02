use super::*;
use std::sync::mpsc;

fn req(peer: i64, work: Work) -> Request {
    Request {
        peer,
        work,
        revision: 1,
    }
}
fn sandbox() -> (tempfile::TempDir, Store, Mutex<Dispatcher>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    db.call(|c|{c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',1),(1,-2,'{}',2),(1,-3,'{}',3)")?;Ok(())}).unwrap();
    let at = Instant::now() - Duration::from_secs(61);
    let mut d = Dispatcher::new(at);
    d.signal(&db, 1, 2, Signal::Activity, at).unwrap();
    (dir, db, Mutex::new(d))
}

#[test]
fn old_ranges_do_not_block_a_seek_or_exceed_the_engine_limit() {
    let shared = Mutex::new(Dispatcher::new(Instant::now()));
    shared.lock().unwrap().level = 0;
    let take = |work| acquire(&shared, req(0, work), false, None).unwrap();
    let _old = [take(Work::Playback).unwrap(), take(Work::Playback).unwrap()];
    assert!(take(Work::Cover(1)).is_none());
    let _seek = [take(Work::Playback).unwrap(), take(Work::Playback).unwrap()];
    assert!(take(Work::Playback).is_none());
}

#[test]
fn idle_and_foreground_share_one_budget_until_cancelled_worker_exits() {
    let (_dir, db, shared) = sandbox();
    let f = acquire(&shared, req(-1, Work::SyncAll), true, None)
        .unwrap()
        .unwrap();
    let n = Instant::now();
    let l = {
        let mut d = shared.lock().unwrap();
        d.signal(&db, 1, 2, Signal::Tick, n).unwrap();
        let l = d.claim(&db, n, |_, _| true).unwrap().unwrap();
        assert_eq!(l.ticket.peer, -2);
        assert!(d.claim(&db, n, |_, _| true).unwrap().is_none());
        l
    };
    let p = acquire(&shared, req(-3, Work::Interact), true, None)
        .unwrap()
        .unwrap();
    assert!(!shared.lock().unwrap().current(&l));
    assert!(
        acquire(&shared, req(-3, Work::Cover(1)), false, None)
            .unwrap()
            .is_none()
    );
    drop(p);
    assert!(
        acquire(&shared, req(-2, Work::Screen), false, None)
            .unwrap()
            .is_none()
    );
    shared.lock().unwrap().abandon(&l);
    let g = acquire(&shared, req(-2, Work::Screen), false, None)
        .unwrap()
        .unwrap();
    assert!(
        acquire(&shared, req(-1, Work::Updates), false, None)
            .unwrap()
            .is_none()
    );
    drop((g, f));
    assert_eq!(shared.lock().unwrap().occupants().count(), 0);
    println!(
        "FIXTURE T3 A4 P4+P5 info=2 P0 peak=3; cancelled holds lane until acknowledged; same peer exclusive; remaining=0"
    );
}
#[test]
fn direct_idle_scope_deadline_late_result_and_warnings() {
    let (_dir, db, shared) = sandbox();
    let warm = |scope| acquire(&shared, req(-1, Work::IdleCover(1)), false, Some(scope));
    assert!(warm((1, 3)).is_err());
    let a = warm((1, 2)).unwrap().unwrap();
    assert!(warm((1, 2)).unwrap().is_none());
    a.current(|| Ok(())).unwrap();
    let mut d = shared.lock().unwrap();
    d.warn("fixture");
    let status = d
        .signal(&db, 1, 2, Signal::Activity, Instant::now())
        .unwrap();
    assert_eq!(status.warning, Some("fixture"));
    assert_eq!(status.running, 1);
    assert!(
        d.signal(&db, 1, 2, Signal::Tick, Instant::now())
            .unwrap()
            .warning
            .is_none()
    );
    drop(d);
    assert_eq!(a.current::<()>(|| panic!("late commit")), Err(STALE));
    drop(a);
    assert!(warm((1, 2)).is_err());
    println!(
        "FIXTURE T3 A4 old scope rejected; warm peak 1; cancelled commit=0; warning one-shot; fresh activity no warm"
    );
}
#[test]
fn overlapping_slow_cover_wave_does_not_serialize_the_tail() {
    let shared = Mutex::new(Dispatcher::new(Instant::now()));
    let take = || acquire(&shared, req(-1, Work::PreparedCover), false, None).unwrap();
    let mut wave: Vec<_> = (0..4).map(|_| take().unwrap()).collect();
    for (p, ms) in wave.iter_mut().zip([3570, 3616, 3617, 3666]) {
        p.started = Instant::now() - Duration::from_millis(ms);
        p.success(4096);
    }
    drop(wave);
    let mut tail = Vec::new();
    while let Some(slot) = take() {
        tail.push(slot);
    }
    assert_eq!(
        tail.len(),
        3,
        "one overlapping slow wave costs only one lane"
    );
    drop(tail);
    for expected in [2, 1, 1] {
        let mut slot = take().unwrap();
        slot.transfer_elapsed = Some(Duration::from_secs(4));
        slot.success(4096);
        drop(slot);
        assert_eq!(shared.lock().unwrap().cover_window, expected);
    }
}

#[test]
fn cover_cooldown_rejects_late_samples_and_cache_time_does_not_cut_capacity() {
    let shared = Mutex::new(Dispatcher::new(Instant::now()));
    let take = || {
        acquire(&shared, req(-1, Work::PreparedCover), false, None)
            .unwrap()
            .unwrap()
    };
    let mut old: Vec<_> = (0..4).map(|_| take()).collect();
    for slot in &mut old {
        slot.success(4096);
    }
    shared.lock().unwrap().cover_cooldown();
    drop(old);
    assert_eq!(shared.lock().unwrap().cover_window, 1);
    for _ in 0..3 {
        let mut slot = take();
        slot.begin_transfer();
        slot.end_transfer();
        slot.started = Instant::now() - Duration::from_secs(5);
        slot.success(4096);
    }
    assert_eq!(shared.lock().unwrap().cover_window, 2);
}

#[test]
fn repeated_mixed_cover_waves_remain_bounded_and_recover() {
    let shared = Mutex::new(Dispatcher::new(Instant::now()));
    let mut samples = 0;
    for i in 0..2000 {
        let mut wave = Vec::new();
        while let Some(mut slot) =
            acquire(&shared, req(-1, Work::PreparedCover), false, None).unwrap()
        {
            slot.transfer_elapsed =
                Some(Duration::from_millis(if i % 29 == 0 { 4590 } else { 475 }));
            if i % 61 == 0 {
                slot.failed();
            } else {
                slot.success(16384);
            }
            wave.push(slot);
        }
        let n = wave.len();
        assert!((1..=5).contains(&n));
        samples += n;
        drop(wave);
        let window = shared.lock().unwrap().cover_window;
        if i % 61 == 0 {
            assert_eq!(window, (n / 2).max(1));
        } else if i % 29 == 0 {
            assert_eq!(window, (n - 1).max(1));
        } else {
            assert!((n..=(n + 1).min(5)).contains(&window));
        }
    }
    assert!(samples > 8000);
    println!("mixed cover samples: {samples}");
}

#[test]
fn prepared_thumbnails_grow_on_latency_and_yield_to_playback() {
    let shared = Mutex::new(Dispatcher::new(Instant::now()));
    let take = |work| acquire(&shared, req(-1, work), false, None).unwrap();
    let file = || take(Work::PreparedCover);
    let mut busy = Vec::new();
    while let Some(slot) = file() {
        busy.push(slot);
    }
    assert_eq!(busy.len(), 4);
    drop(busy);
    for _ in 0..30 {
        let mut slot = file().unwrap();
        slot.started = Instant::now() - Duration::from_millis(300);
        slot.success(2048);
    }
    let busy: Vec<_> = (0..5).map(|_| file().unwrap()).collect();
    assert!(file().is_none());
    let seek = take(Work::Playback).unwrap();
    drop(busy);
    let single = file().unwrap();
    assert!(file().is_none());
    drop((single, seek));
    let mut d = shared.lock().unwrap();
    assert_eq!((d.level, d.cover_window), (1, 5));
    d.sample_cover(Some(0), Duration::from_secs(4));
    assert_eq!(d.cover_window, 5);
    d.sample_cover(Some(4096), Duration::from_secs(3));
    assert_eq!(d.cover_window, 4);
    d.sample_cover(None, Duration::from_millis(3));
    assert_eq!(d.cover_window, 2);
    d.cover_cooldown();
    assert_eq!(d.cover_window, 1);
    for _ in 0..3 {
        d.sample_cover(Some(1024), Duration::from_millis(100));
    }
    assert_eq!(d.cover_window, 2);
}

#[test]
fn rates_and_latency_change_physical_cover_ceiling() {
    let (_dir, _db, shared) = sandbox();
    let lane = || acquire(&shared, req(-1, Work::Cover(0)), false, None).unwrap();
    let mut peaks = vec![];
    for (expect, delay, bytes) in [
        (3, 100, 131072),
        (4, 100, 256),
        (2, 100, 131072),
        (2, 100, 131072),
        (3, 2500, 131072),
        (2, 100, 131072),
    ] {
        let mut batch = Vec::new();
        while let Some(l) = lane() {
            batch.push(l)
        }
        assert_eq!(batch.len(), expect);
        peaks.push(batch.len());
        for mut l in batch {
            l.started = Instant::now() - Duration::from_millis(delay);
            l.success(bytes);
        }
    }
    let mut err = lane().unwrap();
    err.failed();
    drop(err);
    assert_eq!(shared.lock().unwrap().level, 0);
    println!(
        "FIXTURE T3 A4 observed physical ceilings {peaks:?}, synthetic 128KiB/100ms vs 256B/100ms and 2500ms; errors level 0"
    );
}
#[test]
fn blocked_foreground_resumes_after_release_and_priority_is_stable() {
    let (_dir, _db, shared) = sandbox();
    let busy = acquire(&shared, req(-1, Work::SyncAll), true, None)
        .unwrap()
        .unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::scope(|s| {
        s.spawn(|| {
            let _got = acquire(&shared, req(-1, Work::Water), true, None)
                .unwrap()
                .unwrap();
            tx.send(()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(busy);
        rx.recv_timeout(Duration::from_secs(3)).unwrap();
    });
    let mut d = shared.lock().unwrap();
    assert_eq!(d.occupants().count(), 0);
    d.direct.waiters.push((10, req(-1, Work::SyncAll)));
    d.direct.waiters.push((11, req(-1, Work::Interact)));
    assert!(!d.turn(10, req(-1, Work::SyncAll)));
    assert!(d.turn(11, req(-1, Work::Interact)));
    assert!(!d.turn(12, req(-2, Work::Interact)));
    println!(
        "FIXTURE T3 A4 same peer blocked 50ms then woke; pending P0 before P4, FIFO ties; 0 leaks"
    );
}

#[test]
fn playback_direct_late_bytes_share_history_debt() {
    use crate::storage::playback::{Limit, Mode, Phase, Sample};
    let (_dir, db, shared) = sandbox();
    let warm = || acquire(&shared, req(-1, Work::IdleCover(1)), false, Some((1, 2)));
    let mut permit = warm().unwrap().unwrap();
    let report = |phase, seq| {
        shared
            .lock()
            .unwrap()
            .report(
                Sample {
                    session: "preview".into(),
                    seq,
                    phase,
                    buffered: 0.,
                    reserve: None,
                },
                Instant::now(),
            )
            .unwrap()
    };
    report(Phase::Connecting, 1);
    assert!(warm().is_err());
    assert!(permit.current(|| Ok(())).is_err());
    permit.success(262144);
    drop(permit);
    report(Phase::Ended, 2);
    let mut d = shared.lock().unwrap();
    let now = Instant::now();
    d.signal(&db, 1, 2, Signal::Tick, now).unwrap();
    assert!(d.claim(&db, now, |_, _| true).unwrap().is_none());
    let lease = d
        .claim(&db, now + Duration::from_secs(1), |_, _| true)
        .unwrap()
        .unwrap();
    d.configure(
        Limit {
            mode: Mode::Off,
            kib: 0,
        },
        now,
    );
    assert!(!d.current(&lease));
    assert_eq!(d.occupants().count(), 1);
    d.abandon(&lease);
    drop(d);
    assert!(warm().is_err());
    println!(
        "FIXTURE T3c A1/A3 direct cover cancelled before commit; late 262144B charged to history; off holds physical lane until exit"
    );
}

#[test]
fn pause_only_cancels_matching_idle_lane_and_does_not_resurrect_it() {
    let (_dir, _db, shared) = sandbox();
    let warm = acquire(&shared, req(-1, Work::IdleCover(0)), false, Some((1, 2)))
        .unwrap()
        .unwrap();
    let front = acquire(&shared, req(-1, Work::Discovery), false, None)
        .unwrap()
        .unwrap();
    let cancelled = warm.cancellation();
    shared.lock().unwrap().cancel_idle(2, -1);
    shared.lock().unwrap().cancel_idle(1, -2);
    warm.before_send(|| Ok(())).unwrap();
    shared.lock().unwrap().cancel_idle(1, -1);
    shared.lock().unwrap().cancel_idle(1, -1);
    assert!(cancelled.load(Ordering::Acquire));
    assert!(warm.before_send(|| panic!("stale send")).is_err());
    front.before_send(|| Ok(())).unwrap();
    assert_eq!(shared.lock().unwrap().occupants().count(), 2);
    drop(warm);
    assert_eq!(shared.lock().unwrap().occupants().count(), 1);
    println!(
        "FIXTURE T4-S4 wrong scope ignored, idle cancellation visible lock-free, P3 kept; physical lanes 2->1"
    );
}

#[test]
fn dialog_debt_delays_following_cover_until_budget_is_available() {
    use crate::storage::playback::{Limit, Mode};
    let (_dir, _db, shared) = sandbox();
    shared.lock().unwrap().configure(
        Limit {
            mode: Mode::Custom,
            kib: 32,
        },
        Instant::now(),
    );
    let permit = acquire(&shared, req(-1, Work::IdleCover(0)), false, Some((1, 2)))
        .unwrap()
        .unwrap();
    let start = Instant::now();
    shared.lock().unwrap().idle_bytes(4096, start);
    permit.before_send(|| Ok(())).unwrap();
    let elapsed = start.elapsed();
    assert!(elapsed >= Duration::from_millis(125));
    println!(
        "FIXTURE T3c dialogs 4096B at 32KiB/s, elapsed_ms={} before cover",
        elapsed.as_millis()
    );
}

mod load;
