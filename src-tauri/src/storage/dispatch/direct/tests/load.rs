//! Real clock, synthetic data, no external network or global dispatcher.
use super::*;
use crate::storage::playback::{Limit, Mode, Phase, Pressure, Sample};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::thread::sleep;

const FRAME: usize = 8192;
const LINK: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(2);

struct Pipe(TcpStream, TcpStream);

impl Pipe {
    fn new() -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let tx = TcpStream::connect_timeout(&listener.local_addr().unwrap(), TIMEOUT).unwrap();
        let (rx, peer) = listener.accept().unwrap();
        assert_eq!(peer, tx.local_addr().unwrap());
        rx.set_nonblocking(false).unwrap();
        tx.set_nodelay(true).unwrap();
        tx.set_write_timeout(Some(TIMEOUT)).unwrap();
        rx.set_read_timeout(Some(TIMEOUT)).unwrap();
        Self(tx, rx)
    }

    fn frame(&mut self) -> u64 {
        self.0.write_all(&[0x5a; FRAME]).unwrap();
        let mut buf = [0; FRAME];
        let mut received = 0;
        while received < buf.len() {
            let n = self.1.read(&mut buf[received..]).unwrap();
            assert_ne!(n, 0, "unexpected EOF");
            received += n;
        }
        assert_eq!(buf, [0x5a; FRAME]);
        received as u64
    }
}

fn p5(shared: &Mutex<Dispatcher>, peer: i64, work: Work) -> Option<Permit<'_>> {
    match acquire(shared, req(peer, work), false, Some((1, 2))) {
        Ok(permit) => permit,
        Err(STALE) => None,
        Err(e) => panic!("{e}"),
    }
}

#[test]
fn two_p5_lanes_share_one_fixed_link() {
    let (_dir, db, shared) = sandbox();
    let (mut cover, mut info) = (Pipe::new(), Pipe::new());
    let mut rates = Vec::new();
    for mode in [Mode::Auto, Mode::Custom, Mode::Off, Mode::Unlimited] {
        shared
            .lock()
            .unwrap()
            .configure(Limit { mode, kib: 128 }, Instant::now());
        let start = Instant::now();
        let mut sums = [0_u64; 2];
        let mut bins = Vec::new();
        for bin in 0..3 {
            let at = Instant::now();
            if mode == Mode::Auto && bin == 1 {
                // Inject a transport error without changing the physical link.
                acquire(&shared, req(-3, Work::Screen), false, None)
                    .unwrap()
                    .unwrap()
                    .failed();
                assert_eq!(shared.lock().unwrap().level, 0);
            }
            let before = sums;
            // Recovery needs six fast samples (three paired transfers). At
            // 64 KiB/s each pair incurs 17 KiB of debt, plus scheduling time.
            // Keep the fault window short and observe sustained recovery.
            let window = if mode == Mode::Auto && bin == 2 {
                Duration::from_secs(2)
            } else {
                Duration::from_millis(400)
            };
            while at.elapsed() < window {
                let Some(mut a) = p5(&shared, -1, Work::IdleCover(1)) else {
                    sleep(Duration::from_millis(2));
                    continue;
                };
                let mut b = p5(&shared, -2, Work::History).unwrap();
                // Both requests in flight before either reply is charged. Pace
                // the aggregate, not each lane, with no catch-up after a stall.
                sleep(Duration::from_secs_f64((2 * FRAME) as f64 / LINK as f64));
                let x = cover.frame();
                let y = info.frame();
                a.success(x);
                let frame =
                    serde_json::json!({"rpc_meter_v1":{"bytes":y,"attempts":1,"replies":1}});
                let receipt = crate::links::idle::meter::Receipt::history(Some(&frame));
                assert_eq!(receipt.measured(), y);
                shared
                    .lock()
                    .unwrap()
                    .idle_metadata(1, 2, receipt, Instant::now());
                b.success(y);
                drop((a, b));
                sums[0] += x;
                sums[1] += y;
            }
            let dt = at.elapsed().as_secs_f64();
            let bytes = sums[0] + sums[1] - before[0] - before[1];
            bins.push(bytes as f64 / dt);
            println!(
                "T3c {mode:?} bin={bin} ms={:.2} B={bytes} KiB/s={:.2} level={}",
                dt * 1000.,
                bytes as f64 / dt / 1024.,
                shared.lock().unwrap().level
            );
        }
        let dt = start.elapsed().as_secs_f64();
        let bytes = (sums[0] + sums[1]) as f64;
        let rate = bytes / dt / 1024.;
        println!(
            "T3c {mode:?} total_ms={:.2} lanes_B={sums:?} KiB/s={rate:.2}",
            dt * 1000.
        );
        assert!(rate <= 1024.01);
        match mode {
            Mode::Custom => {
                assert!(sums.iter().all(|&s| s > 0));
                assert!(bytes <= dt * 128. * 1024. + (2 * FRAME) as f64);
            }
            Mode::Auto => {
                assert_eq!(shared.lock().unwrap().level, 2);
                assert!(bins[1] < bins[0] && bins[1] < bins[2]);
            }
            Mode::Off => assert_eq!(sums, [0, 0]),
            Mode::Unlimited => {
                let mut d = shared.lock().unwrap();
                d.enqueue(&db, 1, 2, -1, Work::History, Instant::now())
                    .unwrap();
                let lease = d.claim(&db, Instant::now(), |_, _| true).unwrap().unwrap();
                d.abandon(&lease);
                d.enqueue(&db, 1, 2, -1, Work::History, Instant::now())
                    .unwrap();
                db.scan_wait(1, 120).unwrap();
                assert!(db.cooling(1).unwrap());
                assert!(d.claim(&db, Instant::now(), |_, _| true).unwrap().is_none());
                println!("T3c Unlimited history claim before/after 120s platform wait=1/0");
            }
        }
        rates.push(rate);
    }
    assert!(rates[3] > rates[0] && rates[0] > rates[1]);
}

#[test]
fn playback_yields_and_recovers_on_one_simulated_download_connection() {
    let (_dir, _db, shared) = sandbox();
    shared.lock().unwrap().configure(
        Limit {
            mode: Mode::Unlimited,
            kib: 0,
        },
        Instant::now(),
    );
    let (mut idle, mut download) = (Pipe::new(), Pipe::new());
    let start = Instant::now();
    let report = |session: &str, seq, phase, buffered, expected| {
        let mut d = shared.lock().unwrap();
        let now = Instant::now();
        println!(
            "T3c t_ms={} session={session} {phase:?} buffered_s={buffered}",
            start.elapsed().as_millis()
        );
        d.report(
            Sample {
                session: session.into(),
                seq,
                phase,
                buffered,
                reserve: None,
            },
            now,
        )
        .unwrap();
        assert_eq!(d.pressure(now), expected);
    };
    // A synthetic download consumer of the production cap, NOT engine IPC.
    let mut transfer = |expected| {
        let cap = shared.lock().unwrap().pressure(Instant::now()).cap();
        assert_eq!(cap, expected);
        let at = Instant::now();
        let speed = if cap == 0 { LINK } else { cap.min(LINK) };
        sleep(Duration::from_secs_f64(FRAME as f64 / speed as f64));
        let bytes = download.frame();
        let rate = bytes as f64 / at.elapsed().as_secs_f64() / 1024.;
        println!(
            "T3c t_ms={} simulated_download cap_Bps={cap} B={bytes} KiB/s={rate:.2}",
            start.elapsed().as_millis()
        );
        rate
    };
    let cover = || p5(&shared, -1, Work::IdleCover(1));
    let info = || p5(&shared, -2, Work::History);
    let mut initial = cover().unwrap();
    let baseline = transfer(0);
    initial.success(idle.frame());
    drop(initial);
    let pending = cover().unwrap();
    let click = Instant::now();
    report("a", 1, Phase::Connecting, 0., Pressure::Protect);
    assert!(pending.cancellation().load(Ordering::Acquire));
    drop(pending);
    assert!(cover().is_none() && info().is_none());
    assert!(transfer(128 * 1024) < baseline);
    assert!(cover().is_none() && info().is_none());
    report("a", 2, Phase::Playing, 12., Pressure::Protect);
    println!(
        "T3c simulated_first_frame_ms={}",
        click.elapsed().as_millis()
    );
    assert!(info().is_none());
    sleep(Duration::from_secs(3));
    report("a", 3, Phase::Playing, 10., Pressure::Stable);
    assert!(cover().is_none());
    info().unwrap().success(idle.frame());
    assert!(info().is_none());
    transfer(LINK);
    report("a", 4, Phase::Waiting, 0., Pressure::Protect);
    assert!(cover().is_none() && info().is_none());
    report("b", 1, Phase::Connecting, 0., Pressure::Protect);
    report("a", 5, Phase::Ended, 0., Pressure::Protect);
    report("a", 6, Phase::Playing, 30., Pressure::Protect);
    assert!(cover().is_none() && info().is_none());
    transfer(128 * 1024);
    report("b", 2, Phase::Ended, 0., Pressure::Clear);
    cover().unwrap().success(idle.frame());
    transfer(0);
    assert_eq!(shared.lock().unwrap().occupants().count(), 0);
    println!(
        "T3c idle frames: cover=1 protect=0 stable=1 info rebuffer=0 stopped=1 cover; download TCP pairs=1"
    );
}
