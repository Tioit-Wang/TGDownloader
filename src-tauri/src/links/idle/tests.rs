use super::*;
use crate::storage::{catalog::Progress, dispatch::Signal};
use serde_json::json;
use std::{sync::mpsc, time::Duration};

struct Fake<'a>(&'a (dyn Fn(Value) -> Result<Value> + Sync));
impl History for Fake<'_> {
    fn fork(&self) -> Self {
        Self(self.0)
    }
    fn fetch(self, _: &Batch<'_>, request: Value, received: impl FnOnce(Receipt)) -> Result<Value> {
        assert_eq!(request["method"], "history");
        assert_eq!(request["page"]["ascending"], false);
        assert_eq!(request["page"]["limit"], 32);
        let raw = (self.0)(request)?;
        received(Receipt::history(Some(&raw)));
        Ok(raw)
    }
}
fn dialogs(count: i64) -> Vec<Value> {
    (1..=count)
        .map(|id| json!({"id":(-id).to_string(),"kind":"group","protected":id == 1}))
        .collect()
}
fn reply(req: &Value, lo: i32, hi: i32) -> Value {
    let items = (lo..=hi)
        .rev()
        .map(|id| {
            json!({"id":id,"date":id,
        "chat":{"id":req["peer"],"protected":false},"protected":false,
        "media":{"kind":"video","mime":"video/mp4","id":format!("document:{id}"),"size":3}})
        })
        .collect::<Vec<_>>();
    json!({"items":items,"next_cursor":(lo>1).then_some(lo),
        "rpc_meter_v1":{"bytes":3072,"attempts":1,"replies":1}})
}
struct Fixture {
    db: Store,
    shared: Mutex<Dispatcher>,
    generation: i64,
    dir: tempfile::TempDir,
}
impl Fixture {
    fn new(count: i64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("tasks.db")).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        db.catalog_select_root(42, dir.path()).unwrap();
        db.call(move |c| {
            for id in 1..=count {
                c.execute(
                    "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(42,?,'{}',?)",
                    [-id, id],
                )?;
            }
            Ok(())
        })
        .unwrap();
        let generation = db.tracking(42).unwrap().generation;
        let mut fixture = Self {
            db,
            shared: Mutex::new(Dispatcher::new(Instant::now())),
            generation,
            dir,
        };
        fixture.restart();
        fixture
    }
    fn restart(&mut self) {
        let t = Instant::now() - Duration::from_secs(60);
        let mut d = Dispatcher::new(t);
        d.signal(&self.db, 42, self.generation, Signal::Activity, t)
            .unwrap();
        self.shared = Mutex::new(d);
        self.tick();
    }
    fn tick(&self) {
        // Advance between synthetic planner rounds without wall-clock sleeps.
        self.shared
            .lock()
            .unwrap()
            .idle_bytes(0, Instant::now() + Duration::from_secs(60));
        let status = self
            .shared
            .lock()
            .unwrap()
            .signal(&self.db, 42, self.generation, Signal::Tick, Instant::now())
            .unwrap();
        assert_eq!(status.running, 0);
    }
    fn batch(&self) -> Batch<'_> {
        Batch {
            shared: &self.shared,
            db: &self.db,
            account: 42,
            generation: self.generation,
            check: &|| Ok(()),
        }
    }
    fn progress(&self, peer: i64) -> Progress {
        self.db
            .catalog_progress(self.db.catalog_ticket(42, peer).unwrap())
            .unwrap()
    }
    fn count(&self, table: &'static str) -> i64 {
        self.db
            .call(move |c| {
                Ok(c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?)
            })
            .unwrap()
    }
}

#[test]
fn idle_only_and_stale_wakes_do_not_open_transport() {
    let f = Fixture::new(1);
    let mut b = f.batch();
    b.generation += 1;
    b.run::<Fake>(|_| panic!("old generation")).unwrap();
    b.generation -= 1;
    b.account += 1;
    b.run::<Fake>(|_| panic!("old owner")).unwrap();
    let t = Instant::now();
    let other = [
        Work::Screen,
        Work::Updates,
        Work::SyncAll,
        Work::IdleCover(1),
        Work::Fingerprint(1),
    ];
    {
        let mut d = f.shared.lock().unwrap();
        d.cancel(-1);
        for work in other {
            d.enqueue(&f.db, 42, f.generation, -1, work, t).unwrap();
        }
    }
    f.batch().run::<Fake>(|_| panic!("wrong lane")).unwrap();
    let mut d = f.shared.lock().unwrap();
    for work in other {
        let lease = d.claim(&f.db, t, |_, w| w == work).unwrap().unwrap();
        assert_eq!(lease.work(), work);
        d.abandon(&lease);
    }
    d.activity(t);
    d.enqueue(&f.db, 42, f.generation, -1, Work::History, t)
        .unwrap();
    assert!(
        d.claim(&f.db, t + Duration::from_secs(59), |_, _| true)
            .unwrap()
            .is_none()
    );
    drop(d);
    f.batch().run::<Fake>(|_| panic!("not idle")).unwrap();
    println!("FIXTURE 59s=no-open; stale scope=no-open; other lanes retained=5");
}

#[test]
fn overlapping_history_is_bounded_and_commits_out_of_order() {
    let f = Fixture::new(3);
    let (tx, rx) = mpsc::channel();
    let rx = Mutex::new(rx);
    let fetch = |req: Value| {
        assert_eq!(req["page"]["cursor"], 0);
        match req["peer"].as_str().unwrap() {
            "-1" => {
                rx.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                let until = Instant::now() + Duration::from_secs(5);
                while f.count("catalog_display") == 0 {
                    assert!(Instant::now() < until);
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ok(reply(&req, 7, 30))
            }
            "-2" => {
                tx.send(()).unwrap();
                Ok(reply(&req, 1, 2))
            }
            _ => panic!("exceeded pair"),
        }
    };
    f.batch()
        .run(|l| {
            assert!(f.shared.try_lock().unwrap().current(l));
            Ok((dialogs(3), Fake(&fetch)))
        })
        .unwrap();
    assert_eq!(
        (
            f.progress(-1).rows,
            f.progress(-2).rows,
            f.progress(-3).rows
        ),
        (24, 2, 0)
    );
    assert_eq!(f.count("catalog_display"), 26);
    assert_eq!(f.count("tasks"), 0);
    f.tick();
    f.batch()
        .run(|l| {
            assert_eq!(l.ticket().peer, -3);
            Ok((dialogs(3), Fake(&|req| Ok(reply(&req, 1, 1)))))
        })
        .unwrap();
    assert_eq!(f.progress(-3).rows, 1);
    assert_eq!(f.progress(-1).next, Some(6));
    println!(
        "FIXTURE concurrent=2 small committed before large; remaining first before Safe; display=26 tasks=0"
    );
}

#[test]
fn resume_inclusive_catalog_cursor_and_wait_from_real_ipc_fixture() {
    let mut f = Fixture::new(1);
    f.batch()
        .run(|_| Ok((dialogs(1), Fake(&|req| Ok(reply(&req, 7, 30))))))
        .unwrap();
    assert_eq!(f.progress(-1).next, Some(6));
    f.tick();
    f.batch()
        .run(|l| {
            assert_eq!(l.work(), Work::Safe);
            Ok((dialogs(1), crate::ipc::tests::open("flood").unwrap()))
        })
        .unwrap();
    f.db = Store::open(&f.dir.path().join("tasks.db")).unwrap();
    f.restart();
    assert!(f.db.cooling(42).unwrap());
    f.batch().run::<Fake>(|_| panic!("bypassed wait")).unwrap();
    f.db.call(|c| {
        c.execute("UPDATE platform_wait SET until_time=unixepoch()-1", [])?;
        Ok(())
    })
    .unwrap();
    f.tick();
    f.batch()
        .run(|_| {
            Ok((
                dialogs(1),
                Fake(&|req| {
                    assert_eq!(req["page"]["cursor"], 7);
                    Ok(reply(&req, 1, 6))
                }),
            ))
        })
        .unwrap();
    assert_eq!((f.progress(-1).next, f.progress(-1).rows), (None, 30));
    f.tick();
    f.batch().run::<Fake>(|_| panic!("past EOF")).unwrap();
    assert_eq!(f.count("tasks"), 0);
    println!(
        "FIXTURE 60s=First -> Safe; IPC flood persisted after reopen; inclusive=6 exclusive=7 EOF rows=30 tasks=0"
    );
}

#[test]
fn cancelled_or_revoked_during_io_never_advances() {
    for mode in [
        "click",
        "permission",
        "epoch",
        "wrong_peer",
        "empty",
        "disk",
    ] {
        let f = Fixture::new(1);
        let disk = AtomicBool::new(true);
        let check = || {
            disk.load(Ordering::Acquire)
                .then_some(())
                .ok_or(volume::LOW)
        };
        let mut b = f.batch();
        b.check = &check;
        let fetch = |mut req: Value| {
            let mut d = f.shared.try_lock().expect("SHARED held during history");
            match mode {
                "click" => d.activity(Instant::now()),
                "permission" => {
                    f.db.call(|c| {
                        c.execute("UPDATE tracked_groups SET permission='unknown'", [])?;
                        Ok(())
                    })
                    .unwrap()
                }
                "epoch" => f.db.catalog_select_root(42, f.dir.path()).unwrap(),
                "wrong_peer" => req["peer"] = json!("-9"),
                "empty" => return Ok(json!({"items":[],"next_cursor":null})),
                "disk" => disk.store(false, Ordering::Release),
                _ => unreachable!(),
            }
            Ok(reply(&req, 1, 3))
        };
        b.run(|_| Ok((dialogs(1), Fake(&fetch)))).unwrap();
        assert!(f.progress(-1).covered.is_empty(), "{mode}");
        assert_eq!(f.count("catalog_display"), 0);
        f.tick();
    }
    println!(
        "FIXTURE SHARED available during history; late/denied/epoch/malformed/empty/disk: committed=0 active=0"
    );
}

#[test]
fn proxy_disk_and_dialog_checks_fail_closed() {
    let f = Fixture::new(1);
    let root = f.dir.path().canonicalize().unwrap();
    let g = f.generation;
    let default = crate::proxy::endpoint("").unwrap().port();
    // Login, rather than Store::open, installs this account-scoped table.
    f.db.call(|c| {
        c.execute_batch("CREATE TABLE IF NOT EXISTS account_proxy(account INTEGER PRIMARY KEY REFERENCES accounts(id), port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)) STRICT;")?;
        Ok(())
    })
    .unwrap();
    check_context(&f.db, 42, g, default, &root).unwrap();
    assert!(check_context(&f.db, 42, g + 1, default, &root).is_err());
    assert!(check_context(&f.db, 42, g, default, &root.join("other")).is_err());
    f.db.call(|c| {
        c.execute(
            "INSERT INTO account_proxy(account,port) VALUES(42,1234)",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(check_context(&f.db, 42, g, default, &root).is_err());
    check_context(&f.db, 42, g, 1234, &root).unwrap();
    let low = || {
        volume::Lease::with_probe(&f.db, &root, RESERVE, |_| {
            Ok(("idle-test".into(), 5 * volume::GIB))
        })
        .map(|_| ())
    };
    let mut b = f.batch();
    b.check = &low;
    assert_eq!(
        b.run::<Fake>(|_| panic!("started under disk floor")),
        Err(volume::LOW)
    );
    let mut denied = dialogs(1);
    denied[0]["protected"] = Value::Null;
    f.batch()
        .run(|_| Ok((denied, Fake(&|_| panic!("read malformed chat")))))
        .unwrap();
    f.tick();
    assert!(f.progress(-1).covered.is_empty());
    println!(
        "FIXTURE proxy/root/generation mismatches rejected; at reserve=0 opens; malformed=0 history"
    );
}

#[test]
fn continuous_history_runs_one_page_per_tick_and_stops_before_send() {
    let mut f = Fixture::new(1);
    let b = f.batch();
    let stopped = b.run(|_| {
        f.shared.lock().unwrap().activity(Instant::now());
        Ok((dialogs(1), Fake(&|_| panic!("sent after user input"))))
    });
    assert!(stopped.is_err());
    f.tick();
    f.restart();
    let mut stages = Vec::new();
    for hi in [129, 97, 65, 33, 1] {
        let read = |req: Value| {
            assert_eq!(req["page"]["cursor"], if hi == 129 { 0 } else { hi + 1 });
            Ok(reply(&req, (hi - 31).max(1), hi))
        };
        f.batch()
            .run(|lease| {
                stages.push(lease.work());
                Ok((dialogs(1), Fake(&read)))
            })
            .unwrap();
        f.batch()
            .run::<Fake>(|_| panic!("more than one page per round"))
            .unwrap();
        f.tick();
    }
    assert_eq!(
        stages,
        [
            Work::First,
            Work::Safe,
            Work::Safe,
            Work::Safe,
            Work::History
        ]
    );
    assert_eq!((f.progress(-1).rows, f.progress(-1).next), (129, None));
    assert_eq!(f.count("tasks"), 0);
    println!("FIXTURE cancelled before send; stages={stages:?}; 5 ticks, 129 rows, tasks=0");
}

impl Fixture {
    fn set_mode(&self, mode: &'static str) {
        self.set_limit(mode, 1);
    }
    fn set_limit(&self, mode: &'static str, kib: i64) {
        self.db
            .call(move |c| {
                c.execute("UPDATE idle_bandwidth SET mode=?, kib=?", (mode, kib))?;
                Ok(())
            })
            .unwrap();
        // Re-enter scope so the dispatcher reloads this isolated Store's settings.
        let mut d = self.shared.lock().unwrap();
        let t = Instant::now() - Duration::from_secs(60);
        d.signal(&self.db, 42, self.generation, Signal::Stop, t)
            .unwrap();
        d.signal(&self.db, 42, self.generation, Signal::Activity, t)
            .unwrap();
        d.signal(&self.db, 42, self.generation, Signal::Tick, Instant::now())
            .unwrap();
    }
}

#[test]
fn guarded_dialog_pages_keep_lease_and_throttle_history() {
    let f = Fixture::new(1);
    f.set_limit("custom", 2048);
    let b = f.batch();
    let mut worker = crate::ipc::tests::open("groups").unwrap();
    let start = Instant::now();
    let fetch = |req: Value| {
        assert!(start.elapsed() >= Duration::from_millis(195));
        Ok(reply(&req, 1, 1))
    };
    b.run(|lease| {
        let rows = b.groups(lease, &mut worker)?;
        assert_eq!(rows.len(), 2);
        // mock groups omits kind/protection. Supply an explicit authorized
        // synthetic group for the history half; never weaken the real filter.
        let d = f.shared.lock().unwrap();
        let rates = d.idle_rates(42, f.generation, Instant::now());
        assert_eq!(rates.dialogs_rpc_bps, 0);
        assert_eq!(rates.dialogs_estimate_bps, 100 * 1024);
        assert!(!d.idle_ready(lease, start + Duration::from_millis(180)));
        assert!(d.idle_ready(lease, Instant::now() + Duration::from_millis(200)));
        Ok((dialogs(1), Fake(&fetch)))
    })
    .unwrap();
    assert_eq!(f.progress(-1).rows, 1);
    println!(
        "FIXTURE 2048KiB/s IPC dialogs=2 estimates=1 history=1 elapsed_ms={}",
        start.elapsed().as_millis()
    );
}

#[test]
fn history_debt_once_even_after_cancel_and_switch_off() {
    for cancel in [false, true] {
        let f = Fixture::new(2);
        f.set_mode("custom");
        let b = f.batch();
        let first = b.claim(|p| p == -1).unwrap().unwrap();
        let other = b.claim(|p| p == -2).unwrap().unwrap();
        let start = Instant::now();
        b.page(
            first,
            Fake(&|req| {
                if cancel {
                    f.shared.try_lock().unwrap().cancel(-1);
                }
                let mut data = reply(&req, 1, 1);
                data["padding"] = json!("x".repeat(64 * 1024));
                Ok(data)
            }),
        );
        let end = Instant::now();
        assert_eq!(f.progress(-1).rows, if cancel { 0 } else { 1 });
        {
            let d = f.shared.lock().unwrap();
            let rates = d.idle_rates(42, f.generation, end);
            assert_eq!(rates.history_rpc_bps, 768);
            assert_eq!(rates.history_estimate_bps, 0);
            assert!(!d.idle_ready(&other.lease, start + Duration::from_secs(3)));
            assert!(d.idle_ready(&other.lease, end + Duration::from_secs(5)));
        }
        f.set_mode("off");
        assert!(b.before_send(&other.lease).is_err());
        drop(other);
        b.run::<Fake>(|_| panic!("off dispatched")).unwrap();
        f.set_mode("unlimited");
        let resumed = b.claim(|p| p == -2).unwrap().unwrap();
        b.before_send(&resumed.lease).unwrap();
        f.db.scan_wait(42, 60).unwrap();
        assert!(b.before_send(&resumed.lease).is_err());
        println!(
            "FIXTURE cancel={cancel} debt=3..5s at 1KiB/s; off=0 unlimited=ready cooling=blocked"
        );
    }
}

#[test]
fn index_pause_blocks_each_send_and_late_commit_then_resumes() {
    let f = Fixture::new(1);
    f.db.call(|c| {
        c.execute_batch(
            "INSERT INTO tracking_grants(account,peer,enabled) VALUES(42,-1,1);
            INSERT INTO tracking_grant_scope VALUES(42,-1,'fixture',1,1,'media',0);
            INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(42,-1,1,1);",
        )?;
        Ok(())
    })
    .unwrap();
    let pause = |value: bool| {
        f.db.call(move |c| {
            c.execute("UPDATE discovery_state SET index_paused=?", [value])?;
            Ok(())
        })
        .unwrap()
    };
    let b = f.batch();
    let slot = b.claim(|_| true).unwrap().unwrap();
    pause(true);
    assert!(b.before_send(&slot.lease).is_err());
    pause(false);
    b.page(
        slot,
        Fake(&|req| {
            pause(true);
            Ok(reply(&req, 1, 1))
        }),
    );
    assert_eq!(f.progress(-1).rows, 0);
    pause(false);
    f.set_mode("unlimited");
    b.run(|_| Ok((dialogs(1), Fake(&|req| Ok(reply(&req, 1, 1))))))
        .unwrap();
    assert_eq!(f.progress(-1).rows, 1);
    println!("FIXTURE index pause pre-send=blocked late=0 resumed=1");
}

#[test]
fn ipc_history_error_is_metered_before_wait_is_enforced() {
    let f = Fixture::new(1);
    let b = f.batch();
    let slot = b.claim(|_| true).unwrap().unwrap();
    let worker = crate::ipc::tests::open("flood").unwrap();
    let mut charged = None;
    b.before_send(&slot.lease).unwrap();
    let result = worker.fetch(&b, Candidate::new(None).unwrap().request("-1"), |receipt| {
        assert!(!f.db.cooling(42).unwrap());
        b.received(receipt);
        charged = Some((receipt.measured(), receipt.estimated()));
    });
    assert!(result.is_err());
    assert_eq!(charged, Some((0, 128 * 1024)));
    assert!(f.db.cooling(42).unwrap());
    assert!(b.before_send(&slot.lease).is_err());
    println!(
        "FIXTURE IPC history error (measured,estimated)={charged:?} before cooldown, next send blocked"
    );
}

#[path = "../../../../engine/metadata_meter.rs"]
mod engine_meter;

#[test]
fn rpc_retry_totals_cover_and_estimates_do_not_overlap() {
    let f = Fixture::new(1);
    f.set_mode("custom");
    let b = f.batch();
    let slot = b.claim(|_| true).unwrap().unwrap();
    let now = Instant::now();
    let g = f.generation;
    let mut d = f.shared.lock().unwrap();
    let retry = json!({"rpc_meter_v1":{"bytes":4096,"replies":2,"attempts":2}});
    let dialogs = json!({"rpc_meter_v1":{"bytes":8192,"replies":3,"attempts":3},"total":301});
    d.idle_metadata(42, g, Receipt::history(Some(&retry)), now);
    d.idle_metadata(42, g, Receipt::dialogs(Some(&dialogs)), now);
    d.idle_cover_payload(42, g, 1024, now);
    d.idle_cover_payload(42, g, 0, now);
    assert!(!d.idle_ready(&slot.lease, now + Duration::from_millis(17999)));
    assert!(d.idle_ready(&slot.lease, now + Duration::from_secs(18)));
    let r = d.idle_rates(42, g, now);
    assert_eq!(
        (r.history_rpc_bps, r.dialogs_rpc_bps, r.cover_payload_bps),
        (1024, 2048, 256)
    );
    assert_eq!((r.history_estimate_bps, r.dialogs_estimate_bps), (0, 0));
    assert_eq!(d.idle_rates(42, g, now), r);
    d.idle_metadata(43, g, Receipt::history(Some(&retry)), now);
    d.idle_cover_payload(42, g + 1, 4096, now);
    assert_eq!(d.idle_rates(42, g, now), r);
    assert_eq!(d.idle_rates(43, g, now), Default::default());
    assert_eq!(d.idle_rates(42, g + 1, now), Default::default());
    assert_eq!(
        d.idle_rates(42, g, now + Duration::from_secs(4)),
        Default::default()
    );
    println!("FIXTURE RPC retry + snapshot + cover 4s={r:?}; budget=18KiB; expired=0");
}

#[test]
fn missing_invalid_and_incomplete_rpc_counts_are_not_measurements() {
    for m in [
        json!(null),
        json!({"bytes":0,"replies":0,"attempts":0}),
        json!({"bytes":12,"replies":1,"attempts":1}),
        json!({"bytes":u64::MAX,"replies":1,"attempts":1}),
        json!({"bytes":8192,"replies":2,"attempts":1}),
        json!({"bytes":8192,"replies":1,"attempts":2}),
    ] {
        let page = json!({"rpc_meter_v1":m,"total":201});
        let r = Receipt::history(Some(&page));
        assert_eq!(r.measured(), 0);
        assert!(r.estimated() >= 128 * 1024);
        assert_eq!(r.estimated(), r.budget());
        let r = Receipt::dialogs(Some(&page));
        assert_eq!(r.measured(), 0);
        assert!(r.estimated() >= 3 * 400 * 1024);
    }
    let partial = json!({"rpc_meter_v1":{"bytes":8192,"replies":1,"attempts":2}});
    assert_eq!(Receipt::history(Some(&partial)).estimated(), 136 * 1024);
    assert_eq!(Receipt::history(None).budget(), 128 * 1024);
}

#[test]
fn access_retry_and_cadence_stop_block_before_send_without_a_sample() {
    let f = Fixture::new(1);
    let allowed = AtomicBool::new(true);
    let check = || {
        allowed
            .load(Ordering::Acquire)
            .then_some(())
            .ok_or("后台收录已暂停")
    };
    let mut b = f.batch();
    b.check = &check;
    let slot = b.claim(|_| true).unwrap().unwrap();
    allowed.store(false, Ordering::Release);
    assert_eq!(b.before_send(&slot.lease), Err("后台收录已暂停"));
    allowed.store(true, Ordering::Release);
    b.before_send(&slot.lease).unwrap();
    f.db.call(|c| {
        c.execute("INSERT INTO access_checks(account,peer,generation,revision,serial,lease,retry)
            SELECT account,peer,generation,revision,1,0,unixepoch()+120 FROM tracked_groups CROSS JOIN login_generation", [])?;
        Ok(())
    }).unwrap();
    assert!(b.before_send(&slot.lease).is_err());
    b.page(slot, Fake(&|_| panic!("sent during access backoff")));
    assert_eq!(f.progress(-1).rows, 0);
    assert_eq!(
        f.shared
            .lock()
            .unwrap()
            .idle_rates(42, f.generation, Instant::now()),
        Default::default()
    );
}

#[test]
fn dialog_failures_and_stale_slices_never_charge_twice() {
    for mode in ["groups-loop", "groups-short", "flood"] {
        let f = Fixture::new(1);
        let mut worker = crate::ipc::tests::open(mode).unwrap();
        let mut receipts = Vec::new();
        let read = crate::workspace::checked_groups_metered(
            &mut worker,
            &f.db,
            42,
            || Ok(()),
            |r| receipts.push(r),
        );
        assert!(read.is_err());
        assert_eq!(receipts.len(), 1, "{mode}");
        assert_eq!(receipts[0].measured(), 0);
        assert_eq!(receipts[0].estimated(), 400 * 1024);
        assert_eq!(f.db.cooling(42).unwrap(), mode == "flood");
    }
}
