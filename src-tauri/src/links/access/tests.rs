use super::*;
use crate::ipc::tests::open;

fn fixture() -> (tempfile::TempDir, Store, i64) {
    let root = tempfile::tempdir().unwrap();
    let db = Store::open(&root.path().join("access.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, root.path()).unwrap();
    sql(
        &db,
        "INSERT INTO tracked_groups(account,peer,dialog,pinned,sort_key,visited) VALUES(1,-7,'{}',1,4,9); INSERT INTO tracking_prepare VALUES(1,-7,1)",
    );
    let generation = db.tracking(1).unwrap().generation;
    (root, db, generation)
}
fn sql(db: &Store, stmt: &'static str) {
    db.call(move |c| {
        c.execute_batch(stmt)?;
        Ok(())
    })
    .unwrap()
}
fn check(db: &Store, g: i64, r: i64, w: &mut Worker) -> Value {
    active(db, 1, -7, (g, r), |t| probe(w, db, t, true)).unwrap()
}
fn calls(w: &mut Worker) -> Value {
    crate::links::query(w, json!({"method":"status"})).unwrap()["requests"].clone()
}

#[test]
fn a1_offline_wait_and_backoff_do_not_revoke() {
    let (_root, db, g) = fixture();
    let mut offline = open("counts-offline").unwrap();
    let transient = json!({"permission":"allowed","revision":1,"status":"unavailable"});
    for _ in 0..5 {
        assert_eq!(check(&db, g, 1, &mut offline), transient)
    }
    assert_eq!(calls(&mut offline), 1);
    assert!(guard(&db, 1, "-7").is_err());
    assert_eq!(db.cover_failure(1, -7, "original"), "群组核验暂缓5秒");
    assert_eq!(db.cover_failure(1, -8, "original"), "original");
    assert_eq!(db.cover_failure(2, -7, "original"), "original");
    sql(&db, "UPDATE access_checks SET retry=unixepoch()+10");
    assert_eq!(db.cover_failure(1, -7, "original"), "群组核验暂缓10秒");
    sql(&db, "UPDATE access_checks SET retry=unixepoch()+60");
    assert_eq!(db.cover_failure(1, -7, "original"), "群组核验暂缓");
    sql(&db, "UPDATE access_checks SET retry=0");
    assert_eq!(db.cover_failure(1, -7, "original"), "original");
    let mut wait = open("counts-wait").unwrap();
    for _ in 0..5 {
        assert_eq!(
            check(&db, g, 1, &mut wait),
            json!({"permission":"allowed","revision":1,"status":"cooling"})
        )
    }
    assert_eq!(calls(&mut wait), 1);
    assert!(db.cooling(1).unwrap());
    assert!(db.remaining_wait(1).unwrap() > 0);
    assert_eq!(db.remaining_wait(2).unwrap(), 0);
    assert!(background(&db, 1, "-7").is_err());
    let s = db.tracking(1).unwrap();
    assert_eq!(s.groups.len(), 1);
    assert!(s.groups[0].pending);
    println!(
        "FIXTURE T1d A1 offline attempts=5 wire=1 guard=blocked; expire retry; wait attempts=5 wire=1 background=0 rows=1 permission=allowed revision=1"
    );
}
#[test]
fn a2_denial_suppresses_background_without_removing_local_content() {
    let (root, db, g) = fixture();
    let file = root.path().join("local");
    std::fs::write(&file, b"local-fixture").unwrap();
    let mut w = open("counts-denied").unwrap();
    assert_eq!(
        check(&db, g, 1, &mut w),
        json!({"permission":"lost","revision":2,"status":"verified"})
    );
    for _ in 0..8 {
        assert!(guard(&db, 1, "-7").is_err());
        assert!(checked_group(&mut w, &db, 1, "-7", || Ok(()), |_| panic!()).is_err());
        assert!(
            history(
                &mut w,
                &db,
                1,
                "-7",
                json!({"method":"history","peer":"-7"})
            )
            .is_err()
        );
        assert!(db.tracking_pending(1, g).unwrap().is_empty());
    }
    assert_eq!(calls(&mut w), 1);
    let s = db.tracking(1).unwrap();
    let row = &s.groups[0];
    assert!(row.pinned && row.pending && !row.removed && row.visited == 9);
    assert_eq!(std::fs::read(file).unwrap(), b"local-fixture");
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T1d A2 channel_private->lost; checks=1 background rounds=8 wire=0 rows=1 pinned=1 visited=9 pending=1 local=13B readable jobs=0"
    );
}
#[test]
fn a3_busy_lease_expiry_rejects_late_denial_and_wrong_login() {
    let (_root, db, g) = fixture();
    let Start::Probe(old) = db.access_start(1, -7, None).unwrap() else {
        panic!()
    };
    let mut w = open("counts-ok").unwrap();
    assert_eq!(check(&db, g, 1, &mut w)["status"], "busy");
    assert_eq!(calls(&mut w), 0);
    sql(&db, "UPDATE access_checks SET lease=0");
    assert_eq!(check(&db, g, 1, &mut w)["permission"], "allowed");
    assert!(old.finish(&db, Evidence::Lost).is_err());
    assert!(db.access_start(1, -7, Some((g + 1, 1))).is_err());
    assert!(db.access_start(2, -7, None).is_err());
    let new = background(&db, 1, "-7").unwrap().unwrap();
    sql(&db, "UPDATE login_generation SET generation=generation+1");
    assert!(new.finish(&db, Evidence::Lost).is_err());
    assert_eq!(db.tracking(1).unwrap().groups[0].permission, "allowed");
    println!(
        "FIXTURE T1d A3 busy wire=0 retry=1 late denial same revision rejected; stale login+wrong account rejected"
    );
}
#[test]
fn cover_checks_only_target_unless_address_is_missing() {
    for (mode, ok, requests) in [
        ("ok", true, 1),
        ("wrong", false, 1),
        ("fallback", true, 2),
        ("restricted", true, 1),
        ("wait", false, 1),
    ] {
        let (_root, db, _) = fixture();
        let mut w = open(&format!("target-dialog-{mode}")).unwrap();
        let result = checked_dialog(&mut w, &db, 1, "-7", || Ok(()), |_| {}, true);
        assert_eq!(result.is_ok(), ok, "{mode}");
        assert_eq!(calls(&mut w), requests);
        assert_eq!(db.tracking(1).unwrap().groups[0].permission, "allowed");
        if mode == "wait" {
            assert!((60..=66).contains(&db.remaining_wait(1).unwrap()));
            assert!(checked_dialog(&mut w, &db, 1, "-7", || Ok(()), |_| {}, true).is_err());
            assert_eq!(calls(&mut w), 1);
        }
    }
}

#[test]
fn ambiguous_evidence_never_revokes_or_restores() {
    for code in [
        "network",
        "timeout",
        "peer_not_resolved",
        "chat_admin_required",
        "message_deleted",
        "content_protected",
        "other",
    ] {
        assert_eq!(rejection(&json!(code)), Evidence::Unavailable);
    }
    let group = json!({"id":"-7","kind":"group","protected":true});
    assert_eq!(
        dialog(std::slice::from_ref(&group), "-7"),
        Evidence::Allowed
    );
    assert_eq!(dialog(&[group.clone(), group], "-7"), Evidence::Unavailable);
    assert_eq!(dialog(&[], "-7"), Evidence::Unavailable);
    let (_root, db, g) = fixture();
    // Simulate a relationship persisted as restricted by an older build.
    sql(
        &db,
        "UPDATE tracked_groups SET permission='restricted', revision=2; UPDATE tracking_prepare SET revision=2",
    );
    assert!(guard(&db, 1, "-7").is_err());
    for (mode, listed) in [("counts-wrong", true), ("counts-ok", false)] {
        let mut w = open(mode).unwrap();
        let v = active(&db, 1, -7, (g, 2), |t| probe(&mut w, &db, t, listed)).unwrap();
        assert_eq!(v["permission"], "restricted");
        assert_eq!(v["status"], "unavailable");
        sql(&db, "UPDATE access_checks SET retry=0");
    }
    let mut w = open("counts-null").unwrap();
    assert_eq!(check(&db, g, 2, &mut w)["permission"], "allowed");
    println!(
        "FIXTURE T1d ambiguous codes=7 dialog missing/duplicate=unavailable protected=allowed wrong-peer/no-list=unchanged valid+null-estimate=allowed"
    );
}
