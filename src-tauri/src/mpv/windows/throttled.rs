//! Real libmpv, no network, user files, or audio. Run with --ignored --nocapture.
use super::*;
use std::time::{Duration, Instant};

#[derive(Default, Debug)]
struct Metrics {
    stalls: usize,
    wait: f64,
    longest_play: f64,
}

fn stream(level: u8) -> (Arc<Session>, std::thread::JoinHandle<Result<()>>) {
    const FPS: usize = 24;
    const FRAME: usize = 128 * 96 * 3 / 2 + 6;
    const RATE: usize = FPS * FRAME;
    let mut movie = b"YUV4MPEG2 W128 H96 F24:1 Ip A1:1 C420jpeg\n".to_vec();
    for i in 0..16 * FPS {
        movie.extend_from_slice(b"FRAME\n");
        movie.resize(movie.len() + FRAME - 6, 64 + (i % 128) as u8);
    }
    let player = Arc::new(Session::new("test".into(), "test".into()));
    player.state.lock().unwrap().controls.buffer = Some(level);
    let clock = OnceLock::new();
    let source = Arc::new(Source {
        size: movie.len() as i64,
        stop: player.stop.clone(),
        fetch: Box::new(move |at, n| {
            let start = at as usize;
            let end = start + n.min(65536) as usize;
            // Two seconds immediately available, then 65% of playback bitrate.
            let due =
                Duration::from_secs_f64(end.saturating_sub(2 * RATE) as f64 / (0.65 * RATE as f64));
            std::thread::sleep(due.saturating_sub(clock.get_or_init(Instant::now).elapsed()));
            Some(movie[start..end].to_vec())
        }),
    });
    let settings = Settings {
        start: 0.,
        volume: 0.,
        muted: true,
        speed: 1.,
        paused: false,
        remote: true,
    };
    let worker = player.clone();
    let thread = std::thread::spawn(move || run(source, settings, &worker));
    (player, thread)
}

fn measure(level: u8) -> Metrics {
    let (player, thread) = stream(level);
    let start = Instant::now();
    let mut stats = Metrics::default();
    let mut stalled = false;
    let mut segment = None;
    loop {
        let frame = player.frame(128, 96).unwrap();
        let flags = frame[32];
        let pos = f64::from_le_bytes(frame[8..16].try_into().unwrap());
        let now = start.elapsed().as_secs_f64();
        if thread.is_finished() || now > 35. {
            player.cancel();
            panic!("flags={flags} pos={pos} result={:?}", thread.join());
        }
        if segment.is_none() && flags & 7 == 1 && frame.len() > 48 {
            segment = Some(now);
        }
        let Some(since) = segment else { continue };
        let eof = flags & 8 != 0;
        let waiting = flags & 16 != 0;
        if stalled != waiting || eof {
            eprintln!("level={level} wall={now:.3} pos={pos:.3} flags={flags}");
            if stalled {
                stats.wait += now - since;
            } else {
                stats.longest_play = stats.longest_play.max(now - since);
            }
            segment = Some(now);
            stalled = waiting;
            stats.stalls += usize::from(waiting);
        }
        if eof {
            player.cancel();
            thread.join().unwrap().unwrap();
            assert_eq!(flags & 20, 0);
            assert!(pos >= 15.8);
            eprintln!("level={level} {stats:?}");
            return stats;
        }
    }
}

#[test]
#[ignore = "requires prepared libmpv; about 52 seconds"]
fn compare_cache() {
    let low = measure(0);
    let enhanced = measure(2);
    assert!(low.stalls > enhanced.stalls && enhanced.stalls > 0);
    assert!(enhanced.longest_play > low.longest_play);
}

#[test]
#[ignore = "requires prepared libmpv; run serially"]
fn skip_pause_seek() {
    let (player, thread) = stream(3);
    let wait = |seconds, mask, expected, min: f64| {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        loop {
            let frame = player.frame(128, 96).unwrap();
            let flags = frame[32];
            let pos = f64::from_le_bytes(frame[8..16].try_into().unwrap());
            if thread.is_finished() || Instant::now() > deadline {
                player.cancel();
                panic!("expected {expected}, flags={flags} pos={pos}");
            }
            if flags & mask == expected && pos >= min {
                return pos;
            }
        }
    };
    let pos = wait(10, 31u8, 21u8, 0.);
    std::thread::sleep(Duration::from_millis(800));
    player.state.lock().unwrap().controls.skip_buffer = true;
    wait(2, 31, 1, pos + 0.15);
    wait(4, 31, 21, pos + 0.15);
    player.state.lock().unwrap().controls.pause = Some(true);
    let frozen = wait(2, 31, 3, pos);
    let buffered = || {
        let frame = player.frame(128, 96).unwrap();
        assert_eq!(frame[32] & 3, 3);
        let at = f64::from_le_bytes(frame[8..16].try_into().unwrap());
        assert!((at - frozen).abs() < 0.05);
        f64::from_le_bytes(frame[24..32].try_into().unwrap())
    };
    let before = buffered();
    let deadline = Instant::now() + Duration::from_secs(4);
    while buffered() < before + 0.5 {
        assert!(
            Instant::now() < deadline,
            "paused cache stopped at {before}"
        );
    }
    {
        let mut state = player.state.lock().unwrap();
        state.controls.seek = Some(1.);
        state.controls.speed = Some(8.);
        state.controls.skip_buffer = true;
        state.frame = None;
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while wait(2, 31, 3, 0.9) > 1.2 {
        assert!(Instant::now() < deadline);
    }
    player.state.lock().unwrap().controls.pause = Some(false);
    wait(2, 31, 21, 2.);
    player.cancel();
    thread.join().unwrap().unwrap();
}
