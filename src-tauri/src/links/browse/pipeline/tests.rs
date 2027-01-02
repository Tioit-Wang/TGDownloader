use super::*;
use crate::ipc::tests::open as mock;

fn entry(id: i32) -> Value {
    json!({"peer":"-7","method":"media_cover","message_id":id,"media_id":"document:8","size":4096})
}

#[test]
fn hundred_messages_four_metadata_calls_no_image_payloads() {
    let mut rows: Vec<_> = (1..=100).map(entry).collect();
    let mut calls = 0;
    for batch in rows.chunks_mut(32) {
        prepare("-7", batch, true, |req| {
            calls += 1;
            assert_eq!(req["method"], "cover_batch");
            let ids = req["ids"].as_array().unwrap();
            assert!(ids.len() <= 32 && req.get("media_id").is_none());
            Ok(json!({"count":ids.len(),"batch":calls}))
        })
        .unwrap();
    }
    assert_eq!(calls, 4);
    for (n, row) in rows.iter().enumerate() {
        assert_eq!(row["batch"], 1 + n / 32);
        assert_eq!(row["small"], true);
    }
    let mut multiple = [entry(1), entry(1), entry(2)];
    multiple[1]["media_id"] = "document:10".into();
    multiple[2]["media_id"] = "photo:11".into();
    prepare("-7", &mut multiple, true, |q| {
        assert_eq!(q["ids"], json!([1, 2]));
        Ok(json!({"batch":501,"count":2}))
    })
    .unwrap();
    assert_eq!(multiple[1]["media_id"], "document:10");
    assert!(multiple[2].get("small").is_none());
}

#[test]
fn malformed_plans_never_authorize_file_reads() {
    for mut requests in [vec![], vec![entry(1); 33], vec![entry(0)], vec![entry(-1)]] {
        assert_eq!(
            prepare("-7", &mut requests, true, |_| panic!()),
            Err(INVALID)
        );
    }
    assert_eq!(
        prepare("-1", &mut [entry(1)], false, |_| panic!()),
        Err(INVALID)
    );
    for reply in [
        json!({"batch":0,"count":1}),
        json!({"batch":1,"count":2}),
        Value::Null,
    ] {
        let mut rows = [entry(1)];
        assert_eq!(prepare("-7", &mut rows, false, |_| Ok(reply)), Err(INVALID));
        assert!(rows[0].get("batch").is_none());
    }
    let mut hd = [entry(1)];
    prepare("-7", &mut hd, false, |_| Ok(json!({"batch":7,"count":1}))).unwrap();
    assert!(hd[0].get("small").is_none());
}

#[test]
fn expired_slots_are_reprepared_once_without_replaying_completed_files() {
    let task = Task::register(None).unwrap();
    let mut rounds = vec![];
    let mut sent = vec![];
    retry_expired(
        &[entry(1), entry(2), entry(3)],
        &task,
        |indices, retry, emit| {
            rounds.push(indices.to_vec());
            for &i in indices {
                emit(
                    i,
                    if i == 1 && !retry {
                        json!({"failure":"封面引用已过期"})
                    } else {
                        json!(i)
                    },
                )?;
            }
            Ok(())
        },
        |i, value| {
            assert_eq!(value, i);
            sent.push(i);
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(rounds, [vec![0, 1, 2], vec![1]]);
    assert_eq!(sent, [0, 2, 1]);
    let result = retry_expired(
        &[entry(1)],
        &task,
        |_, retry, emit| {
            assert!(!retry);
            emit(0, json!({"failure":"封面引用已过期"}))?;
            Err(PLATFORM_WAIT)
        },
        |_, _| panic!(),
    );
    assert_eq!(result, Err(PLATFORM_WAIT));
}

#[test]
fn a_slow_first_file_does_not_hold_back_later_slots() {
    let task = Task::register(None).unwrap();
    let (release, blocked) = mpsc::channel();
    let blocked = Mutex::new(blocked);
    let mut order = vec![];
    drain(
        32,
        2,
        &task,
        |next, _| {
            let i = next.fetch_add(1, Ordering::AcqRel);
            if i >= 32 {
                return Ok(None);
            }
            if i == 0 {
                blocked
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(3))
                    .unwrap();
            }
            Ok(Some((i, json!(i))))
        },
        |i, v| {
            assert_eq!(v, i);
            order.push(i);
            if i == 31 {
                release.send(()).unwrap();
            }
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(order, (1..32).chain([0]).collect::<Vec<_>>());
}

#[test]
fn cancellation_is_local_and_stops_refill() {
    let key = "cancel-grid-1";
    let task = Task::register(Some(key.into())).unwrap();
    assert!(Task::register(Some(key.into())).is_err());
    for bad in ["", "../", &"a".repeat(65)] {
        assert!(Task::register(Some(bad.into())).is_err());
    }
    let other = Task::register(Some("other-grid".into())).unwrap();
    let called = AtomicUsize::new(0);
    let result = drain(
        32,
        1,
        &task,
        |next, _| {
            called.fetch_add(1, Ordering::Relaxed);
            cancel(key)?;
            Ok(Some((next.fetch_add(1, Ordering::AcqRel), Value::Null)))
        },
        |_, _| panic!("cancelled result reached UI"),
    );
    assert_eq!(result, Err(CANCELLED));
    assert_eq!(called.load(Ordering::Relaxed), 1);
    assert!(reusable(&result, true));
    assert!(!reusable(&result, false));
    assert!(!reusable(&Err(NETWORK), true));
    assert!(!reusable(&Err(PLATFORM_WAIT), true));
    assert!(!reusable(&Err("会话禁止保存"), true));
    other.check().unwrap();
    drop(task);
    Task::register(Some(key.into())).unwrap().check().unwrap();
}

#[test]
fn remote_wait_stops_future_jobs_without_losing_delivered_slots() {
    let task = Task::register(None).unwrap();
    let mut seen = vec![];
    let result = drain(
        10,
        1,
        &task,
        |next, _| {
            let i = next.fetch_add(1, Ordering::AcqRel);
            assert!(i <= 3);
            if i == 3 {
                return Err(PLATFORM_WAIT);
            }
            Ok(Some((i, json!(true))))
        },
        |i, _| {
            seen.push(i);
            Ok(())
        },
    );
    assert_eq!(result, Err(PLATFORM_WAIT));
    assert_eq!(seen, [0, 1, 2]);
    let opts = Options {
        id: -7,
        background: false,
        small: false,
        comparison: true,
    };
    assert_eq!(
        image_slot(&entry(1), opts, Err(NETWORK)).unwrap()["failure"],
        NETWORK
    );
    assert_eq!(
        image_slot(&entry(1), opts, Err(NO_COVER)).unwrap()["frame"],
        true
    );
    for reason in ["跟踪状态已变更", PLATFORM_WAIT, "会话禁止保存"] {
        assert_eq!(image_slot(&entry(1), opts, Err(reason)), Err(reason));
    }
}

#[test]
fn concurrent_check_is_bound_to_the_transport_and_visit() {
    let worker = mock("shared").unwrap();
    let other = mock("shared").unwrap();
    let key = || Key {
        account: 42,
        peer: -7,
        scope: (1, 2, 3),
        visit: None,
    };
    let now = Instant::now();
    let prior = Verified {
        at: now,
        key: key(),
        epoch: worker.transport_epoch().into(),
    };
    let mut request = Verification {
        started: now,
        key: key(),
    };
    assert!(request.matches(&prior, &worker.fork()));
    assert!(!request.matches(&prior, &other));
    request.started = now + Duration::from_millis(1);
    assert!(!request.matches(&prior, &worker));
    request.started = now;
    for stale in [
        Key {
            account: 43,
            ..key()
        },
        Key { peer: -9, ..key() },
        Key {
            scope: (2, 2, 3),
            ..key()
        },
        Key {
            scope: (1, 3, 3),
            ..key()
        },
        Key {
            scope: (1, 2, 4),
            ..key()
        },
        Key {
            visit: Some("different".into()),
            ..key()
        },
    ] {
        request.key = stale;
        assert!(!request.matches(&prior, &worker));
    }
}

#[test]
fn real_ipc_batch_one_resolution_and_independent_image_inboxes() {
    let mut w = mock("cover-pipeline").unwrap();
    let mut rows: Vec<_> = (1..=32).map(entry).collect();
    prepare("-7", &mut rows, true, |request| query(&mut w, request)).unwrap();
    let worker = Mutex::new(w);
    let task = Task::register(None).unwrap();
    let mut indexes = vec![];
    drain(
        32,
        4,
        &task,
        |next, _| {
            let i = next.fetch_add(1, Ordering::AcqRel);
            let Some(row) = rows.get(i) else {
                return Ok(None);
            };
            let mut reader = worker.lock().unwrap().fork();
            let reply = query(&mut reader, row.clone())?;
            Ok(Some((i, reply)))
        },
        |i, reply| {
            assert_eq!(reply["slot"], i + 1);
            indexes.push(i);
            Ok(())
        },
    )
    .unwrap();
    assert_ne!(indexes[0], 0);
    indexes.sort_unstable();
    assert_eq!(indexes, (0..32).collect::<Vec<_>>());
    let totals = query(
        &mut worker.into_inner().unwrap(),
        json!({"method":"status"}),
    )
    .unwrap();
    assert_eq!(totals, json!({"plans":1,"files":32}));
}
