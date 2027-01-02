use super::*;
use crate::storage::playback::{
    Limit, Mode,
    Phase::{self, *},
    Pressure::*,
    Sample,
};
fn sample(name: &str, seq: u64, phase: Phase, buffered: f64) -> Sample {
    reserved(name, seq, phase, buffered, None)
}
fn reserved(name: &str, seq: u64, phase: Phase, buffered: f64, reserve: Option<f64>) -> Sample {
    Sample {
        session: name.into(),
        seq,
        phase,
        buffered,
        reserve,
    }
}
#[test]
fn playback_sessions_protect_stabilize_seek_and_end() {
    let (_dir, db, mut d, t) = fixture();
    let at = |ms: u64| t + Duration::from_millis(60000 + ms);
    d.enqueue(&db, 1, 2, -1, IdleCover(1), at(0)).unwrap();
    let cover = take(&mut d, &db, at(0)).unwrap();
    d.report(sample("main", 0, Connecting, 0.), at(0)).unwrap();
    assert_eq!(d.pressure(at(0)).cap(), 131072);
    assert!(!d.current(&cover));
    assert_eq!(d.occupants().count(), 1);
    d.abandon(&cover);
    d.enqueue(&db, 1, 2, -1, IdleCover(2), at(1)).unwrap();
    d.enqueue(&db, 1, 2, -2, History, at(1)).unwrap();
    assert!(take(&mut d, &db, at(699)).is_none());
    d.report(sample("main", 1, Playing, 8.), at(700)).unwrap();
    d.report(sample("main", 2, Playing, 9.), at(3699)).unwrap();
    assert!(take(&mut d, &db, at(3699)).is_none());
    d.report(sample("main", 3, Playing, 10.), at(3700)).unwrap();
    assert_eq!(d.pressure(at(3700)).cap(), 1048576);
    assert!(d.queue.is_empty());
    d.enqueue(&db, 1, 2, -1, IdleCover(3), at(3700)).unwrap();
    d.enqueue(&db, 1, 2, -2, History, at(3700)).unwrap();
    let info = take(&mut d, &db, at(3700)).unwrap();
    assert_eq!(info.work(), History);
    assert!(d.idle_ready(&info, at(3700)));
    assert!(!d.idle_admissible(First, at(3701)));
    d.abandon(&info);
    assert!(!d.idle_admissible(First, at(3702)));
    for (i, ms) in [(4, 8700), (5, 13700)] {
        d.report(sample("main", i, Playing, 9.), at(ms)).unwrap();
    }
    assert!(d.idle_admissible(First, at(13700)));
    assert!(!d.idle_admissible(IdleCover(1), at(13700)));
    assert!(!d.idle_admissible(Fingerprint(1), at(13700)));
    d.report(sample("hover", 1, Connecting, 0.), at(13701))
        .unwrap();
    d.report(sample("hover", 3, Waiting, 19.), at(13702))
        .unwrap();
    d.report(sample("hover", 2, Ended, 0.), at(13703)).unwrap();
    assert_eq!(d.pressure(at(13703)), Protect);
    d.report(sample("hover", 4, Ended, 0.), at(13704)).unwrap();
    d.report(sample("hover", 5, Waiting, 0.), at(13705))
        .unwrap();
    assert_eq!(d.pressure(at(13705)), Stable);
    d.report(sample("main", 6, Playing, 7.99), at(13706))
        .unwrap();
    assert_eq!(d.pressure(at(13706)), Protect);
    d.report(sample("main", 7, Playing, 10.), at(13707))
        .unwrap();
    d.report(sample("main", 8, Playing, 10.), at(16707))
        .unwrap();
    assert_eq!(d.pressure(at(21708)), Protect);
    d.activity(at(21708));
    d.report(sample("main", 9, Ended, 0.), at(21709)).unwrap();
    assert_eq!(d.pressure(at(21709)).cap(), 0);
    assert!(!d.idle_admissible(First, at(81707)));
    assert!(d.idle_admissible(First, at(81708)));
    assert!(d.report(sample("", 0, Playing, 0.), t).is_err());
    assert!(d.report(sample("bad", 0, Playing, f64::NAN), t).is_err());
    println!(
        "FIXTURE T3c A1/A2 simulated click=0 first_frame=700ms buffer=8s stable=3700ms 1 info/10s hover blocks 13701ms seek buffer=7.99s blocks 13706ms stale heartbeat blocks 21708ms idle again 81708ms"
    );
}
#[test]
fn playback_modes_shared_byte_curves_auto_feedback_and_wait() {
    let (_dir, db, mut d, t) = fixture();
    let mut now = t + Duration::from_secs(60);
    let payload = vec![0u8; 65536];
    for (mode, expected) in [
        (Mode::Auto, 262144),
        (Mode::Custom, 131072),
        (Mode::Off, 0),
        (Mode::Unlimited, 1048576),
    ] {
        d.configure(Limit { mode, kib: 128 }, now);
        let mut series = [0; 3];
        for i in 0..48 {
            if d.idle_admissible(History, now) {
                d.idle_bytes(payload.len() as u64, now);
                series[i / 16] += payload.len();
            }
            now += Duration::from_micros(62500);
        }
        assert_eq!(series, [expected; 3]);
        println!("FIXTURE T3c A3 synthetic 1MiB/s 65536B frames {mode:?} 1s bins bytes={series:?}");
    }
    d.configure(
        Limit {
            mode: Mode::Custom,
            kib: 128,
        },
        now,
    );
    d.idle_bytes(32000, now);
    d.idle_bytes(99072, now);
    assert!(!d.idle_admissible(IdleCover(1), now + Duration::from_millis(999)));
    now += Duration::from_secs(1);
    assert!(d.idle_admissible(IdleCover(1), now));
    d.configure(Limit::default(), now);
    d.sample(1024, Duration::from_secs(3));
    d.idle_bytes(65536, now);
    assert!(!d.idle_admissible(History, now + Duration::from_millis(999)));
    now += Duration::from_secs(1);
    for _ in 0..6 {
        d.sample(131072, Duration::from_millis(100));
    }
    d.idle_bytes(65536, now);
    now += Duration::from_micros(62500);
    assert!(d.idle_admissible(History, now));
    d.configure(
        Limit {
            mode: Mode::Unlimited,
            kib: 0,
        },
        now,
    );
    d.enqueue(&db, 1, 2, -1, History, now).unwrap();
    db.scan_wait(1, 120).unwrap();
    assert!(take(&mut d, &db, now).is_none());
    println!(
        "FIXTURE T3c A3 concurrent 32000+99072B eligible at 1000ms; auto 64->1024KiB/s; unlimited platform wait blocked"
    );
}
#[test]
fn playback_modes_reopen_and_reject_invalid_settings() {
    let (dir, db, _, _) = fixture();
    assert_eq!(db.idle_bandwidth().unwrap(), Limit::default());
    for mode in [Mode::Auto, Mode::Custom, Mode::Unlimited, Mode::Off] {
        let limit = Limit { mode, kib: 137 };
        db.save_idle_bandwidth(limit).unwrap();
        let second = Store::open(&dir.path().join("tasks.db")).unwrap();
        assert_eq!(second.idle_bandwidth().unwrap(), limit);
        assert!(
            second
                .save_idle_bandwidth(Limit {
                    mode: Mode::Custom,
                    kib: 0
                })
                .is_err()
        );
        assert!(
            second
                .save_idle_bandwidth(Limit { mode, kib: 102401 })
                .is_err()
        );
        assert_eq!(db.idle_bandwidth().unwrap(), limit);
    }
    let mut restart = Dispatcher::new(Instant::now());
    let now = Instant::now();
    restart.signal(&db, 1, 2, Signal::Activity, now).unwrap();
    restart
        .signal(&db, 1, 2, Signal::Tick, now + Duration::from_secs(60))
        .unwrap();
    assert!(take(&mut restart, &db, now + Duration::from_secs(60)).is_none());
    println!(
        "FIXTURE T3c A3 four modes reopened; invalid writes rejected; restarted scheduler off"
    );
}
#[test]
fn playback_reserve_target_high_default_and_expired_protection() {
    let (_dir, _db, mut d, t) = fixture();
    let at = |ms: u64| t + Duration::from_millis(60000 + ms);
    // High reserve requires buffered to meet that target for 3 continuous seconds.
    d.report(reserved("main", 1, Playing, 20., Some(60.)), at(0))
        .unwrap();
    assert_eq!(d.pressure(at(0)), Protect);
    d.report(reserved("main", 2, Playing, 65., Some(60.)), at(700))
        .unwrap();
    d.report(reserved("main", 3, Playing, 70., Some(60.)), at(3699))
        .unwrap();
    assert_eq!(d.pressure(at(3699)), Protect);
    d.report(reserved("main", 4, Playing, 70., Some(60.)), at(3700))
        .unwrap();
    assert_eq!(d.pressure(at(3700)), Stable);
    // Omitting reserve restores the 8s default and restarts the sustained window.
    d.report(reserved("main", 5, Playing, 9., None), at(4000))
        .unwrap();
    assert_eq!(d.pressure(at(4000)), Protect);
    d.report(reserved("main", 6, Playing, 9., None), at(6999))
        .unwrap();
    assert_eq!(d.pressure(at(6999)), Protect);
    d.report(reserved("main", 7, Playing, 9., None), at(7000))
        .unwrap();
    assert_eq!(d.pressure(at(7000)), Stable);
    // A higher target makes the same buffered level insufficient again.
    d.report(reserved("main", 8, Playing, 20., Some(64.)), at(7100))
        .unwrap();
    assert_eq!(d.pressure(at(7100)), Protect);
    // Retire the under-buffered session before checking the next one in isolation.
    d.report(sample("main", 9, Ended, 0.), at(7200)).unwrap();
    let at = |ms: u64| t + Duration::from_millis(68000 + ms);
    // Expired heartbeat protection holds even after a previously satisfied target.
    d.report(reserved("high", 1, Playing, 70., Some(60.)), at(0))
        .unwrap();
    d.report(reserved("high", 2, Playing, 70., Some(60.)), at(3000))
        .unwrap();
    assert_eq!(d.pressure(at(3000)), Stable);
    assert_eq!(d.pressure(at(8001)), Protect);
    d.report(reserved("high", 3, Playing, 70., Some(60.)), at(8001))
        .unwrap();
    assert_eq!(d.pressure(at(8001)), Protect);
    d.report(reserved("high", 4, Playing, 70., Some(60.)), at(11001))
        .unwrap();
    assert_eq!(d.pressure(at(11001)), Stable);
    // Reserve bounds are inclusive; invalid targets reject the sample.
    assert!(
        d.report(reserved("bound", 1, Playing, 10., Some(0.)), t)
            .is_ok()
    );
    assert!(
        d.report(reserved("bound", 2, Playing, 10., Some(512.)), t)
            .is_ok()
    );
    for bad in [-0.1, 512.1, f64::NAN, f64::INFINITY] {
        assert!(
            d.report(reserved("bad", 1, Playing, 10., Some(bad)), t)
                .is_err()
        );
    }
    println!("FIXTURE reserve high=60s default=8s bounds=0..512 expired heartbeat keeps Protect");
}
