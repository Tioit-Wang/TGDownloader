//! Synthetic transport; real process, protocol, durable page, search and scope checks.
use super::*;
use crate::ipc::{Worker, tests::open};
use serde_json::json;

fn fixture() -> (tempfile::TempDir, Store, Ticket, i64) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    db.catalog_select_root(42, dir.path()).unwrap();
    db.call(|c|{c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(42,-7,'{}',1); INSERT INTO tracking_prepare VALUES(42,-7,1);")?;Ok(())}).unwrap();
    let generation = db.tracking(42).unwrap().generation;
    let t=prepare(&db,42,generation,-7,1,|req|{
        assert_eq!(req["method"],"history");
        assert_eq!(req["page"]["cursor"],0);
        Ok(json!({"items":[{"id":3,"date":42,"chat":{"id":"-7","protected":false},"protected":false,"media":{"kind":"video","mime":"video/mp4","id":"document:5","size":4}}],"next_cursor":3}))
    }).unwrap().unwrap();
    assert!(!db.tracking(42).unwrap().groups[0].pending);
    assert_eq!(db.catalog_progress(t).unwrap().next, Some(2));
    (dir, db, t, generation)
}
fn calls(worker: &mut Worker) -> u64 {
    crate::links::query(worker, json!({"method":"status"})).unwrap()["requests"]
        .as_u64()
        .unwrap()
}
fn coverage(dir: &tempfile::TempDir, db: &Store, total: Value, complete: bool) {
    let root = dir
        .path()
        .canonicalize()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let result = db
        .call(move |c| {
            crate::storage::catalog::search::search(
                c,
                42,
                &root,
                serde_json::from_value(json!({"category":"all"})).unwrap(),
            )
        })
        .unwrap();
    assert_eq!(result["matched"], 1);
    assert_eq!(result["complete"], complete);
    assert_eq!(result["total"], total);
    assert_eq!(db.task_count(42).unwrap(), 0);
}
#[test]
fn one_count_rpc_after_prepare_then_local_calibration() {
    let (dir, db, t, g) = fixture();
    let mut worker = open("counts-ok").unwrap();
    coverage(&dir, &db, Value::Null, false);
    assert_eq!(count_hint(&db, t, g, 1, &mut worker), Ok(true));
    coverage(&dir, &db, json!(200), false);
    assert_eq!(calls(&mut worker), 1);
    let done = db
        .catalog_commit(
            t,
            Page {
                account: 42,
                peer: -7,
                cursor: Some(2),
                scanned: Span { lo: 1, hi: 2 },
                resources: vec![],
            },
        )
        .unwrap();
    assert_eq!(count_hint(&db, done, g, 1, &mut worker), Ok(false));
    assert_eq!(calls(&mut worker), 1);
    coverage(&dir, &db, json!(1), true);
    println!(
        "FIXTURE T2a A4 real SQLite+Node IPC: unknown -> ~200 -> local 1; 1 count, 0 extra history, 0 jobs"
    );
}
#[test]
fn counts_never_rewrite_coverage_or_retry_during_cooldown() {
    let (dir, db, t, g) = fixture();
    let p = db.catalog_progress(t).unwrap();
    for mode in [
        "counts-wrong",
        "counts-denied",
        "counts-offline",
        "counts-null",
        "counts-wait",
    ] {
        let mut worker = open(mode).unwrap();
        let r = count_hint(&db, t, g, 1, &mut worker);
        match mode {
            "counts-offline" => assert_eq!(r, Ok(false)),
            "counts-null" => assert_eq!(r, Ok(true)),
            "counts-wait" => {
                assert_eq!(r, Err("平台等待，请稍后继续"));
                assert!(db.cooling(42).unwrap());
                assert_eq!(
                    count_hint(&db, t, g, 1, &mut worker),
                    Err("平台等待尚未结束")
                );
            }
            "counts-denied" => assert_eq!(r, Err("无权限或会话不可访问")),
            _ => assert_eq!(r, Err("统计结果无效或已过期")),
        }
        assert_eq!(calls(&mut worker), 1);
        assert_eq!(db.catalog_progress(t).unwrap(), p);
        coverage(&dir, &db, Value::Null, false);
    }
    println!(
        "FIXTURE T2a A4 wrong peer/deny/offline/null/wait retain 1 local and cursor 2; cooldown retry RPC=0 jobs=0"
    );
}
#[test]
fn stale_grants_never_start_count() {
    let (dir, db, t, g) = fixture();
    let mut worker = open("counts-ok").unwrap();
    for (ticket, generation, revision) in [
        (t, g + 1, 1),
        (t, g, 2),
        (
            Ticket {
                epoch: t.epoch + 1,
                ..t
            },
            g,
            1,
        ),
    ] {
        assert!(count_hint(&db, ticket, generation, revision, &mut worker).is_err());
    }
    db.call(|c| {
        c.execute_batch("UPDATE tracked_groups SET permission='restricted'")?;
        Ok(())
    })
    .unwrap();
    assert!(count_hint(&db, t, g, 1, &mut worker).is_err());
    assert_eq!(calls(&mut worker), 0);
    coverage(&dir, &db, Value::Null, false);
    println!("FIXTURE T2a A4 stale login/revision/directory and restricted: 0 count calls, 0 jobs");
}
