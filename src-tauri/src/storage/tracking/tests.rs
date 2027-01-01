use super::*;
use serde_json::json;
use std::sync::{Arc, Barrier};

fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    (dir, db)
}
fn dialog() -> Value {
    json!({"id":"-7","kind":"channel","protected":false,"title":"fixture"})
}
fn add(db: &Store) -> Status {
    let generation = db.tracking(1).unwrap().generation;
    db.add_checked(1, generation, vec!["-7".into()], vec![dialog()])
        .unwrap()
        .remove(0)
        .status
}
fn counts(db: &Store) -> (i64, i64, i64, i64) {
    db.call(|c|Ok(c.query_row("SELECT (SELECT count(*) FROM tracked_groups),(SELECT count(*) FROM tracking_grants),(SELECT count(*) FROM tracking_prepare),(SELECT count(*) FROM tasks)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?)).unwrap()
}
#[test]
fn a1_preexisting_legacy_plan_and_favorites_not_imported() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut c = Connection::open(&path).unwrap();
    let migrations = super::super::MIGRATIONS;
    let base = migrations.iter().position(|s| *s == SCHEMA).unwrap();
    super::super::migrate(&mut c, &migrations[..base]).unwrap();
    c.execute("INSERT INTO accounts VALUES(1,?)", ["a".repeat(64)])
        .unwrap();
    c.execute_batch("INSERT INTO group_favorites VALUES(1,-7);
        INSERT INTO subscriptions(account,peer,root,options) VALUES(1,-7,'fixture','{}');
        INSERT INTO schedules(subscription,mode,value,due,proxy) VALUES(1,'startup',0,0,'fixture');").unwrap();
    drop(c);
    for _ in 0..2 {
        let db = Store::open(&path).unwrap();
        assert!(db.tracking(1).unwrap().groups.is_empty());
        assert_eq!(counts(&db), (0, 0, 0, 0));
        assert!(db.favorites(1).unwrap().contains("-7"));
        let subscriptions = db.subscriptions(1).unwrap();
        assert_eq!(subscriptions.len(), 1);
        assert_eq!(
            subscriptions[0]["schedule"],
            json!({"mode":"startup","value":0,"due":0,"proxy":"fixture"})
        );
        assert_eq!(subscriptions[0]["runs"], json!([]));
        assert_eq!(subscriptions[0]["revision"], 1);
    }
    println!(
        "FIXTURE A1 old plan=1 favorites=1 runs=0; tracked/grants/prepare/jobs=0/0/0/0 reopen x2"
    );
}
#[test]
fn a2_parallel_fast_and_batch_add_is_account_scoped() {
    let (dir, db) = fixture();
    db.register(2, "b".repeat(64)).unwrap();
    db.call(|c| {
        c.execute("INSERT INTO signed_out VALUES(1,0)", [])?;
        Ok(())
    })
    .unwrap();
    let epoch = db.tracking(2).unwrap().generation;
    db.add_checked(2, epoch, vec!["-7".into()], vec![dialog()])
        .unwrap();
    db.call(|c|{c.execute_batch("UPDATE tracked_groups SET pinned=1 WHERE account=2;INSERT INTO signed_out VALUES(2,0);DELETE FROM signed_out WHERE account=1;")?;Ok(())}).unwrap();
    let epoch = db.tracking(1).unwrap().generation;
    let barrier = Arc::new(Barrier::new(8));
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let other = Store::open(&dir.path().join("test.db")).unwrap();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                other
                    .add_checked(1, epoch, vec!["-7".into(); 1 + i % 2], vec![dialog()])
                    .unwrap()
            })
        })
        .collect();
    let outcomes: Vec<_> = threads
        .into_iter()
        .flat_map(|t| t.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| r.status == Status::Added)
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| r.status == Status::Existing)
            .count(),
        11
    );
    assert_eq!(db.tracking_pending(1, epoch).unwrap(), [(-7, 1)]);
    assert_eq!(db.tracking(1).unwrap().groups.len(), 1);
    assert!(!db.tracking(1).unwrap().groups[0].pinned);
    assert!(db.tracking(2).is_err());
    assert_eq!(counts(&db), (2, 0, 2, 0));
    db.call(|c| {
        c.execute_batch(
            "INSERT INTO signed_out VALUES(1,0);DELETE FROM signed_out WHERE account=2;",
        )?;
        Ok(())
    })
    .unwrap();
    let b = db.tracking(2).unwrap();
    assert_eq!(b.groups.len(), 1);
    assert!(b.groups[0].pinned);
    assert_eq!(b.groups[0].revision, 1);
    println!(
        "FIXTURE A2 8 connections, 12 selections, added=1 existing=11 prepare=1 jobs=0 second account unchanged"
    );
}
#[test]
fn a3_protected_channel_is_trackable_but_invalid_dialogs_fail_closed() {
    let (_dir, db) = fixture();
    let epoch = db.tracking(1).unwrap().generation;
    assert!(checked_dialog("-7", Some(&dialog())).is_ok());
    let results = db
        .add_checked(
            1,
            epoch,
            ["-7", "-8", "-9", "-10", "7", "-07"]
                .map(String::from)
                .to_vec(),
            vec![
                json!({"id":"-7","kind":"channel","protected":true}),
                json!({"id":"-8","kind":"group"}),
                json!({"id":"-9","kind":"private","protected":false}),
            ],
        )
        .unwrap();
    assert_eq!(results[0].status, Status::Added);
    assert_eq!(results.len(), 6);
    assert!(results[1..].iter().all(|r| r.status == Status::Unavailable));
    assert_eq!(counts(&db), (1, 0, 1, 0));
    assert_eq!(db.tracking_pending(1, epoch).unwrap(), [(-7, 1)]);
    assert_eq!(db.tracking(1).unwrap().groups[0].dialog["protected"], true);
}
#[test]
fn a4_removed_requires_explicit_restore() {
    let (_dir, db) = fixture();
    assert_eq!(add(&db), Status::Added);
    db.call(|c|{c.execute_batch("UPDATE tracked_groups SET removed_at=1,revision=2,pinned=1;INSERT INTO tracking_grants(account,peer,enabled) VALUES(1,-7,0)")?;Ok(())}).unwrap();
    assert_eq!(add(&db), Status::Restore);
    let view = db.tracking(1).unwrap();
    assert_eq!(view.groups.len(), 1);
    let row = &view.groups[0];
    assert!(row.removed && row.pinned && !row.subscribed);
    assert_eq!(row.revision, 2);
    assert!(db.tracking_pending(1, view.generation).unwrap().is_empty());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("FIXTURE A4 restore=1 revision=2 pinned=true active preparation=0 subscribed=false");
}
#[test]
fn a5_stale_epoch_and_ambiguous_owner_cannot_write() {
    let (_dir, db) = fixture();
    let epoch = db.tracking(1).unwrap().generation;
    db.call(|c| {
        c.execute_batch("INSERT INTO signed_out VALUES(1,0); DELETE FROM signed_out;")?;
        Ok(())
    })
    .unwrap();
    assert!(matches!(
        db.add_checked(1, epoch, vec!["-7".into()], vec![dialog()]),
        Err(Error::WrongAccount)
    ));
    db.register(2, "b".repeat(64)).unwrap();
    assert!(db.tracking(1).is_err());
    assert_eq!(counts(&db), (0, 0, 0, 0));
}
#[test]
fn a6_failure_in_prepare_rolls_back_entire_batch() {
    let (_dir, db) = fixture();
    let epoch = db.tracking(1).unwrap().generation;
    db.call(|c|{c.execute_batch("CREATE TEMP TRIGGER fail_prepare BEFORE INSERT ON tracking_prepare WHEN new.peer=-8 BEGIN SELECT RAISE(ABORT,'injected'); END;")?;Ok(())}).unwrap();
    let mut second = dialog();
    second["id"] = json!("-8");
    assert!(matches!(
        db.add_checked(
            1,
            epoch,
            vec!["-7".into(), "-8".into()],
            vec![dialog(), second]
        ),
        Err(Error::Sql(_))
    ));
    assert_eq!(counts(&db), (0, 0, 0, 0));
    assert_eq!(add(&db), Status::Added);
}

#[test]
fn a7_prepare_retries_offline_and_fences_late_directory_then_stops() {
    use crate::links::intake::prepare;
    use crate::storage::catalog::{Kind, Span};
    let (dir, db) = fixture();
    db.catalog_select_root(1, dir.path()).unwrap();
    assert_eq!(add(&db), Status::Added);
    assert_eq!(add(&db), Status::Existing);
    let view = db.tracking(1).unwrap();
    assert!(view.groups[0].pending);
    let epoch = view.generation;
    let page = json!({"items":[
        {"id":10,"date":20,"chat":{"id":"-7","protected":true},"protected":true,"expiring":false,"media":{"kind":"document","mime":"video/mp4","id":"document:5","size":99}},
        {"id":9,"date":19,"chat":{"id":"-7","protected":false},"protected":true,"expiring":true,"media":{"kind":"photo","id":"photo:1","size":9}},
        {"id":8,"date":18,"chat":{"id":"-7","protected":false},"protected":false}
    ],"next_cursor":8});
    assert_eq!(
        prepare(&db, 1, epoch, -7, 1, |_| Err("offline")),
        Err("offline")
    );
    let other = tempfile::tempdir().unwrap();
    assert!(
        prepare(&db, 1, epoch, -7, 1, |_| {
            db.catalog_select_root(1, other.path()).unwrap();
            Ok(page.clone())
        })
        .is_err()
    );
    let t = db.catalog_ticket(1, -7).unwrap();
    assert_eq!(db.catalog_progress(t).unwrap().rows, 0);
    drop(db);
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    let mut calls = 0;
    for expected in [true, false] {
        assert_eq!(
            prepare(&db, 1, epoch, -7, 1, |request| {
                calls += 1;
                assert_eq!(request["method"], "history");
                assert_eq!(request["page"]["cursor"], 0);
                Ok(page.clone())
            })
            .map(|ticket| {
                if let Some(t) = ticket {
                    assert_eq!(db.catalog_ticket(1, -7).unwrap(), t)
                }
                ticket.is_some()
            }),
            Ok(expected)
        );
    }
    assert_eq!(calls, 1);
    let ticket = db.catalog_ticket(1, -7).unwrap();
    let progress = db.catalog_progress(ticket).unwrap();
    assert_eq!(progress.rows, 1);
    assert_eq!(progress.covered, [Span { lo: 8, hi: 10 }]);
    assert_eq!(
        db.catalog_list(ticket, Some(Kind::Video), None, 10)
            .unwrap()
            .len(),
        1
    );
    assert!(!db.tracking(1).unwrap().groups[0].pending);
    assert_eq!(counts(&db), (1, 0, 0, 0));
    println!(
        "FIXTURE A7 offline retained; late page rejected; after restart head calls=1 scanned=3 videos=1 jobs=0"
    );
}
