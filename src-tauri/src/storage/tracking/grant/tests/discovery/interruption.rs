use super::*;
use crate::storage::access::{Evidence, Start};
use crate::storage::tracking::manage::Action;

fn change(db: &Store, action: Action, head: Option<i32>) -> Result<()> {
    let s = db.tracking(1)?;
    let safe = json!({"id":"-7","protected":false,"kind":"group"}).to_string();
    db.manage_verified(
        1,
        s.generation,
        Some("-7".into()),
        Some(s.groups[0].revision),
        action,
        Some(safe),
        head,
    )?;
    Ok(())
}
fn access(db: &Store, e: Evidence) {
    let s = db.tracking(1).unwrap();
    let Start::Probe(t) = db
        .access_start(1, -7, Some((s.generation, s.groups[0].revision)))
        .unwrap()
    else {
        panic!()
    };
    t.finish(db, e).unwrap();
}
fn removed(db: &Store) {
    change(db, Action::Remove, None).unwrap();
    // Deterministic synthetic timeline: subscription began at 100, removal 102.
    sql(
        db,
        "UPDATE tracked_groups SET removed_at=102; UPDATE tracking_interruptions SET removed_at=102",
    );
}
fn choices(db: &Store) -> (bool, bool, i32, i32) {
    db.call(|c| {
        Ok(c.query_row(
            "SELECT subscription,catch_up,watermark,floor FROM tracking_interruptions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?)
    })
    .unwrap()
}
#[test]
fn a1_revoke_before_page_commit_and_rollback_on_failed_freeze() {
    let (_dir, db) = fixture(true);
    let old = fence(&db);
    sql(
        &db,
        "CREATE TEMP TRIGGER abort_freeze BEFORE INSERT ON tracking_interruptions BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    );
    assert!(change(&db, Action::Remove, None).is_err());
    assert_eq!(fence(&db), old);
    sql(&db, "DROP TRIGGER abort_freeze");
    removed(&db);
    assert!(commit(&db, old, page(101, 104)).is_err());
    assert!(db.discovery_fence(1, -7).is_err());
    let row = &db.tracking(1).unwrap().groups[0];
    assert!(row.removed && row.ever_subscribed && !row.subscribed && !row.pending);
    assert!(keys(&db).is_empty());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T1c A1 abort=rollback active->removed grant=1->2 enabled=1->0 late-page=rejected candidates=0 jobs=0"
    );
}
#[test]
fn a2_default_keeps_index_position_and_no_download() {
    let (dir, db) = fixture(true);
    change(&db, Action::Pin { enabled: true }, None).unwrap();
    change(&db, Action::Visit, None).unwrap();
    let before = db.tracking(1).unwrap().groups[0].visited;
    removed(&db);
    browse(&db, 101, 104, None);
    drop(db);
    let db = Store::open(&dir.path().join("fixture.db")).unwrap();
    change(&db, Action::Restore, None).unwrap();
    assert_eq!(choices(&db), (false, false, 100, 100));
    let s = db.tracking(1).unwrap();
    assert_eq!(s.groups.len(), 1);
    let r = &s.groups[0];
    assert!(r.pinned && !r.removed && !r.subscribed && r.ever_subscribed);
    assert_eq!(r.visited, before);
    assert_eq!(r.resources, 4);
    assert!(db.discovery_fence(1, -7).is_err());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T1c A2 remove/browse/reopen/default: 1 row pinned+visited unchanged options=0/0 index=104 watermark=100 jobs=0"
    );
}
#[test]
fn a2_subscription_only_requires_new_valid_head() {
    let (_dir, db) = fixture(false);
    removed(&db);
    let only = Action::RestoreSubscription { catch_up: false };
    for bad in [None, Some(99)] {
        assert!(change(&db, only.clone(), bad).is_err());
        assert!(db.tracking(1).unwrap().groups[0].removed)
    }
    change(&db, only, Some(104)).unwrap();
    assert_eq!(choices(&db), (true, false, 100, 100));
    assert_eq!(snapshot(&db)["watermark"], 104);
    assert!(!commit(&db, fence(&db), page(101, 104)).unwrap());
    assert!(keys(&db).is_empty());
    println!("FIXTURE T1c A2 options=1/0 missing+old-head=rollback baseline=104 candidates=0");
}
#[test]
fn a3_reauthorized_removed_browse_then_two_unique_publications() {
    let (_dir, db) = fixture(false);
    removed(&db);
    access(&db, Evidence::Lost);
    assert!(change(&db, Action::Restore, None).is_err());
    access(&db, Evidence::Allowed);
    assert!(db.tracking(1).unwrap().groups[0].removed);
    browse(&db, 101, 104, None);
    change(&db, Action::RestoreSubscription { catch_up: true }, None).unwrap();
    assert_eq!(choices(&db), (true, true, 100, 100));
    let mut raw = page(101, 104);
    raw["items"][2]["date"] = json!(99);
    let f = fence(&db);
    assert_eq!(f.grant, 3);
    assert!(!commit(&db, f, raw.clone()).unwrap());
    assert_eq!(keys(&db), [103, 104]);
    let root = root(&db);
    assert_eq!(enqueue_candidates(&db, &root), 2);
    let before = task_keys(&db);
    assert_eq!(before, ["1/-7/103/document:103", "1/-7/104/document:104"]);
    assert!(commit(&db, f, raw.clone()).is_err());
    assert!(!commit(&db, fence(&db), raw).unwrap());
    assert_eq!(keys(&db), [103, 104]);
    assert_eq!(snapshot(&db)["watermark"], 104);
    assert_eq!(enqueue_candidates(&db, &root), 0);
    let after = task_keys(&db);
    assert_eq!(after, before);
    println!(
        "FIXTURE T1c A3 storage route+insert_from task keys before={before:?} after={after:?} inserted=2/0"
    );
    println!(
        "FIXTURE T1c A3 options=1/1 removed access lost->allowed stays removed index=104 watermark=100->104 old=101,102 candidate grant3 keys before/after replay=103,104/103,104"
    );
}
#[test]
fn t1d_a3_user_pause_survives_loss_and_recovery() {
    let (_dir, db) = fixture(false);
    action(&db, "pause", Some(102)).unwrap();
    browse(&db, 100, 102, None);
    let old = fence(&db);
    assert!(!old.active());
    let Start::Probe(t) = db.access_start(1, -7, None).unwrap() else {
        panic!()
    };
    t.finish(&db, Evidence::Lost).unwrap();
    assert!(db.browse_scope(1, -7, None, true).is_err());
    assert!(db.discovery_fence(1, -7).is_err());
    access(&db, Evidence::Allowed);
    assert!(t.finish(&db, Evidence::Lost).is_err());
    assert!(db.browse_scope(1, -7, None, true).is_ok());
    assert!(!fence(&db).active());
    assert_eq!(snapshot(&db)["watermark"], 100);
    assert_eq!(snapshot(&db)["paused"], true);
    assert!(commit(&db, old, page(101, 104)).is_err());
    assert!(commit(&db, fence(&db), page(101, 104)).is_err());
    assert_eq!(db.tracking(1).unwrap().groups[0].resources, 3);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T1d A3 permission allowed/lost/allowed index permitted=1/0/1 index rows=3 subscription pause=user/blocked/user watermark=100 grant=1 late-denial=rejected jobs=0"
    );
}

fn root(db: &Store) -> String {
    db.call(|c| {
        Ok(
            c.query_row("SELECT root FROM catalog_roots WHERE account=1", [], |r| {
                r.get(0)
            })?,
        )
    })
    .unwrap()
}

// Feed the real router and queue with synthetic, already-resolved destinations.
// This exercises the storage boundary, not download::subscriptions::stage.
fn enqueue_candidates(db: &Store, root: &str) -> usize {
    use crate::storage::routing::{Decision, route};
    let root = root.to_owned();
    db.call(move |c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let candidates = tx.prepare("SELECT rowid,message,source FROM discovery_candidates ORDER BY message")?
            .query_map([], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i32>(1)?,r.get::<_,String>(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut count = 0;
        for (id, message, source) in candidates {
            assert!(matches!(route(&tx, id)?, Decision::Download { .. }));
            let item = json!({"peer":"-7","message_id":message,"media_id":source,"size":100,"path":format!("-7/{message}.mp4")});
            count += Store::insert_from(&tx, 1, &root, vec![item], "subscription", Some(id))?;
        }
        tx.commit()?;
        Ok(count)
    }).unwrap()
}
fn task_keys(db: &Store) -> Vec<String> {
    db.call(|c| {
        Ok(c.prepare(
            "SELECT printf('%d/%d/%d/%s',account,peer,message,media) FROM tasks ORDER BY message",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
    })
    .unwrap()
}
#[test]
fn a1_mixed_queue_claim_races_remove_at_transfer_boundary() {
    let (dir, db) = fixture(false);
    let root = root(&db);
    let old = fence(&db);
    assert!(!commit(&db, old, page(101, 105)).unwrap());
    assert_eq!(enqueue_candidates(&db, &root), 5);
    let auto = || db.claim_scoped(1, root.clone(), true).unwrap();
    let done = auto().unwrap();
    let sending = auto().unwrap();
    let pending = auto().unwrap();
    assert!(db.start_transfer(&done).unwrap());
    assert!(db.start_transfer(&sending).unwrap());
    let receipt = |id| json!({"file":format!("-7/{id}.mp4"),"sha256":"a".repeat(64),"bytes":100,"reused":0,"ms":1});
    assert!(db.complete_job(done, receipt(101)).unwrap());
    let manual =
        json!({"peer":"-7","message_id":99,"media_id":"document:99","size":100,"path":"-7/99.mp4"});
    assert_eq!(db.enqueue(1, root.clone(), vec![manual]).unwrap(), 1);
    let rows = || db.queue_rows(1, root.clone()).unwrap();
    let row = |id: i32| rows().into_iter().find(|r| r["message"] == id).unwrap();
    let unchanged = [row(99), row(101), row(102)];
    assert_eq!(unchanged[0]["state"], "waiting");
    assert_eq!(unchanged[1]["state"], "completed");
    assert_eq!(unchanged[2]["started"], true);
    let gate = Arc::new(Barrier::new(2));
    let claimant = {
        let queue = Store::open(&dir.path().join("fixture.db")).unwrap();
        let barrier = gate.clone();
        let path = root.clone();
        std::thread::spawn(move || {
            barrier.wait();
            queue.claim_scoped(1, path, true).unwrap()
        })
    };
    gate.wait();
    change(&db, Action::Remove, None).unwrap();
    let raced = claimant.join().unwrap();
    if let Some(job) = &raced {
        assert!(!db.start_transfer(job).unwrap());
    }
    assert!(!db.start_transfer(&pending).unwrap());
    assert!(auto().is_none());
    assert_eq!(unchanged, [row(99), row(101), row(102)]);
    for id in 103..=105 {
        let r = row(id);
        assert_eq!(r["state"], "paused");
        assert_eq!(r["started"], false);
    }
    assert!(db.complete_job(sending, receipt(102)).unwrap());
    assert_eq!(row(102)["state"], "completed");
    assert_eq!(task_keys(&db).len(), 6);
    println!(
        "FIXTURE T1c A1 mixed DB manual99=waiting done101=completed started102=completed claimed103=paused race104_claim={} waiting105=paused post_remove_claim=0 post_remove_start=0",
        raced.is_some()
    );
}

#[test]
fn t1d_a2_a3_paused_queue_lease_stays_blocked_after_recovery() {
    let (_dir, db) = fixture(false);
    let root = root(&db);
    assert!(!commit(&db, fence(&db), page(101, 102)).unwrap());
    assert_eq!(enqueue_candidates(&db, &root), 2);
    let rows = || db.queue_rows(1, root.clone()).unwrap();
    let id = rows()[0]["id"].as_i64().unwrap();
    assert!(
        db.control(1, id, crate::storage::queue::Control::Pause)
            .unwrap()
    );
    action(&db, "pause", Some(102)).unwrap();
    let before = rows();
    assert!(
        before
            .iter()
            .all(|r| r["state"] == "paused" && r["attempt"] == 0)
    );
    assert!(
        before
            .iter()
            .any(|r| r["userBlocked"] == true && r["reason"] == "用户暂停")
    );
    assert!(
        before
            .iter()
            .any(|r| r["userBlocked"] == false && r["reason"] == "订阅暂停")
    );
    let auto = || db.claim_scoped(1, root.clone(), true).unwrap();
    assert!(auto().is_none());
    access(&db, Evidence::Lost);
    for _ in 0..8 {
        assert!(auto().is_none());
    }
    assert_eq!(rows(), before);
    access(&db, Evidence::Allowed);
    assert!(auto().is_none());
    assert_eq!(rows(), before);
    assert_eq!(snapshot(&db)["watermark"], 102);
    assert!(!fence(&db).active());
    println!(
        "FIXTURE T1d A2/A3 allowed/lost/allowed auto calls=1/8/1 leases=0/0/0 tasks=2 reasons=user+subscription unchanged attempts=0 watermark=102"
    );
}

#[test]
fn t1d_a3_release_only_live_permission_pause_and_preserve_other_fences() {
    let (_dir, db) = fixture(false);
    let root = root(&db);
    assert!(!commit(&db, fence(&db), page(101, 105)).unwrap());
    assert_eq!(enqueue_candidates(&db, &root), 5);
    let row = |id: i32| {
        db.queue_rows(1, root.clone())
            .unwrap()
            .into_iter()
            .find(|r| r["message"] == id)
            .unwrap()
    };
    let claim = || db.claim_scoped(1, root.clone(), true).unwrap();
    let low = claim().unwrap();
    assert!(db.pause_space(&low, 37).unwrap());
    assert!(
        db.control(
            1,
            row(102)["id"].as_i64().unwrap(),
            crate::storage::queue::Control::Pause
        )
        .unwrap()
    );
    let lease = claim().unwrap();
    sql(
        &db,
        "UPDATE tasks SET state='cooldown',available=unixepoch()+3600 WHERE message=104;
              UPDATE tasks SET write_authorized=0 WHERE message=105",
    );
    let before = [row(101), row(102)];
    let due = row(104)["available"].clone();
    access(&db, Evidence::Restricted);
    assert_eq!(row(103)["reason"], "群组访问暂停");
    assert!(!db.start_transfer(&lease).unwrap());
    assert!(claim().is_none());
    access(&db, Evidence::Unavailable);
    assert_eq!(row(103)["state"], "paused");
    sql(&db, "UPDATE access_checks SET retry=0");
    access(&db, Evidence::Allowed);
    assert_eq!([row(101), row(102)], before);
    assert_eq!(row(101)["spaceOffset"], 37);
    assert_eq!(row(103)["state"], "waiting");
    assert_eq!(row(104)["state"], "cooldown");
    assert_eq!(row(104)["available"], due);
    assert_eq!(row(105)["state"], "paused");
    let next = claim().unwrap();
    assert_eq!(next.id, lease.id);
    assert_eq!(next.attempt, lease.attempt + 1);
    assert!(!db.start_transfer(&lease).unwrap());
    assert!(db.start_transfer(&next).unwrap());
    assert!(claim().is_none());
    println!(
        "FIXTURE T1d A3 restricted/unavailable/allowed 101=space-offset37 102=user unchanged 103=waiting old-start=0 next-start=1 104=cooldown unchanged 105=write-denied additional leases=0"
    );
}

#[test]
fn t1d_a3_migrate_revoked_and_remove_while_blocked() {
    for legacy in [true, false] {
        let (_dir, db) = fixture(false);
        let root = root(&db);
        assert!(!commit(&db, fence(&db), page(101, 102)).unwrap());
        assert_eq!(enqueue_candidates(&db, &root), 2);
        if legacy {
            sql(
                &db,
                "DROP TRIGGER subscription_revoke_paused; DROP TRIGGER subscription_pause_after_loss",
            );
        }
        access(&db, Evidence::Lost);
        change(&db, Action::Remove, None).unwrap();
        let rows = || db.queue_rows(1, root.clone()).unwrap();
        if legacy {
            assert!(rows().iter().all(|r| r["writeAuthorized"] == true));
            sql(&db, crate::storage::access::QUEUE_SCHEMA);
        }
        let before = rows();
        assert_eq!(before.len(), 2);
        assert!(
            before
                .iter()
                .all(|r| r["reason"] == "订阅授权已撤销" && r["writeAuthorized"] == false)
        );
        access(&db, Evidence::Allowed);
        assert_eq!(rows(), before);
        assert!(db.claim_scoped(1, root, true).unwrap().is_none());
        println!(
            "FIXTURE T1c A1 T1d A3 legacy={legacy} lost->remove->allowed paused=2 revoked=2 write=0 lease=0"
        );
    }
}

#[test]
fn t1d_a3_background_loss_then_active_recovery_rechecks_root_and_pause() {
    let (_dir, db) = fixture(false);
    let root = root(&db);
    assert!(!commit(&db, fence(&db), page(101, 102)).unwrap());
    assert_eq!(enqueue_candidates(&db, &root), 2);
    let Start::Probe(ticket) = db.access_start(1, -7, None).unwrap() else {
        panic!()
    };
    assert_eq!(
        ticket.finish(&db, Evidence::Lost).unwrap()["permission"],
        "lost"
    );
    assert!(db.access_start(1, -7, None).is_err());
    sql(
        &db,
        "UPDATE tasks SET root=root||'-other' WHERE message=102",
    );
    access(&db, Evidence::Allowed);
    let rows = db.queue_rows(1, root.clone()).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["state"], "waiting");
    assert_eq!(
        db.queue_rows(1, format!("{root}-other")).unwrap()[0]["state"],
        "paused"
    );
    access(&db, Evidence::Lost);
    sql(&db, "UPDATE discovery_state SET pause_head=102");
    access(&db, Evidence::Allowed);
    assert_eq!(
        db.queue_rows(1, root.clone()).unwrap()[0]["reason"],
        "订阅暂停"
    );
    assert!(db.claim_scoped(1, root, true).unwrap().is_none());
    println!(
        "FIXTURE T1d A3 background ticket lost -> active allowed same root waiting=1 wrong root paused=1; pause during loss -> subscription paused leases=0"
    );
}
