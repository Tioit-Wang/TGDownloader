use super::*;
use crate::links::discovery::commit;
use serde_json::json;

fn sql(db: &Store, s: &'static str) {
    db.call(move |c| {
        c.execute_batch(s)?;
        Ok(())
    })
    .unwrap()
}
fn count(db: &Store, q: &'static str) -> i64 {
    db.call(move |c| Ok(c.query_row(q, [], |r| r.get(0))?))
        .unwrap()
}
fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    for peer in [-7, -8] {
        db.catalog_ticket(1, peer).unwrap();
    }
    sql(&db,"INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1),(1,-8,'{}',2);
        INSERT INTO tracking_grants VALUES(1,-7,1,1),(1,-8,1,1);
        INSERT INTO tracking_grant_scope SELECT 1,peer,root,100,100,'inherit',0 FROM catalog_roots JOIN tracked_groups USING(account);
        INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,100),(1,-8,1,100);");
    (dir, db)
}
fn page(peer: i64, n: i32, start: i64) -> Value {
    let items=(101..=100+n).rev().map(|id|json!({"id":id,"date":start+i64::from(id-101),"chat":{"id":peer.to_string(),"protected":false},"protected":false,"text":"synthetic-secret","media":{"id":format!("document:{id}"),"name":"demo.mp4","kind":"video","mime":"video/mp4","size":100,"duration":30,"width":1920,"height":1080,"variants":[{"media_id":format!("document:1{id}"),"size":50,"mime":"video/mp4","width":1280,"height":720}]}})).collect::<Vec<_>>();
    json!({"items":items,"next_cursor":101})
}
fn scan(db: &Store, peer: i64, n: i32) {
    commit(db, db.discovery_fence(1, peer).unwrap(), page(peer, n, 101)).unwrap();
}
fn query(db: &Store, mut q: Value) -> Value {
    q["account"] = json!("1");
    q["generation"] = json!(db.call(|c| generation(c, 1)).unwrap());
    if q["result"].is_null() {
        q["result"] = json!("discovered")
    }
    db.discovery_activity(1, serde_json::from_value(q).unwrap())
        .unwrap()
}
fn control(db: &Store, mut rule: Value, recheck: bool) -> Value {
    let f = db.discovery_fence(1, -7).unwrap();
    let mut full = serde_json::to_value(Rule::default()).unwrap();
    for (k, v) in rule.as_object_mut().unwrap() {
        full[k] = v.clone()
    }
    json!({"account":"1","peer":"-7","action":"group","generation":f.generation,"grantRevision":f.grant,"revision":f.revision,"globalRevision":f.global,"rules":full,"recheck":recheck})
}
fn change(db: &Store, input: Value) -> Result<Value> {
    let state = db.discovery_control(1, serde_json::from_value(input).unwrap(), None)?;
    Ok(serde_json::to_value(state).unwrap()["change"].clone())
}
#[test]
fn b1_late_publication_uses_snapshot_not_fetch_time() {
    let (dir, db) = fixture();
    let mut request = control(&db, json!({"mode":"image"}), false);
    request["action"] = json!("global");
    request["revision"] = json!(0);
    for key in ["peer", "globalRevision", "grantRevision", "recheck"] {
        request.as_object_mut().unwrap().remove(key);
    }
    let old = db.discovery_fence(1, -7).unwrap();
    let when = change(&db, request.clone()).unwrap()["effective"]
        .as_i64()
        .unwrap();
    assert!(change(&db, request).is_err());
    assert!(commit(&db, old, page(-7, 2, when - 1)).is_err());
    drop(db);
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    commit(
        &db,
        db.discovery_fence(1, -7).unwrap(),
        page(-7, 2, when - 1),
    )
    .unwrap();
    let stats = query(&db, json!({}));
    assert_eq!(stats["totals"]["matched"], 1);
    assert_eq!(stats["totals"]["filtered"], 1);
    assert_eq!(stats["entries"][0]["ruleRevision"], 0);
    assert_eq!(stats["entries"][1]["ruleRevision"], 1);
    assert_eq!(count(&db, "SELECT message FROM discovery_candidates"), 101);
    println!(
        "B1 effective={when}: -1s default v0 video=matched; +0s v1 video=filtered; reopen and stale fence checked"
    );
}
const QUEUE:&str="INSERT INTO tasks(account,peer,message,media,bytes,root,relative,origin,candidate_id,write_authorized)
 SELECT account,peer,message,source,100,root,'fixture','subscription',rowid,1 FROM discovery_candidates WHERE message<=105;
 INSERT INTO dispatched_candidates(candidate_id) SELECT candidate_id FROM tasks WHERE candidate_id IS NOT NULL;";
#[test]
fn b2_scope_claim_first_start_decisions_and_denial() {
    let (_dir, db) = fixture();
    scan(&db, -7, 10);
    scan(&db, -8, 1);
    sql(&db, QUEUE);
    sql(&db,"UPDATE tasks SET state='downloading',started=1 WHERE message=102;
        UPDATE tasks SET state='cooldown',started=0 WHERE message=102;
        UPDATE tasks SET state='downloading' WHERE message=103;
        UPDATE tasks SET state='completed' WHERE message=104;
        UPDATE tasks SET origin='manual',candidate_id=NULL WHERE message=105;
        INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,'review','global',
        CASE message WHEN 106 THEN 'review' WHEN 107 THEN 'ignored' ELSE 'manual' END,0,'similar',1,'{}',1 FROM discovery_candidates WHERE message BETWEEN 106 AND 108;");
    let req = control(&db, json!({"mode":"image"}), true);
    sql(
        &db,
        "UPDATE tracked_groups SET permission='lost' WHERE peer=-7",
    );
    assert!(change(&db, req.clone()).is_err());
    sql(
        &db,
        "UPDATE tracked_groups SET permission='allowed' WHERE peer=-7; UPDATE tasks SET state='waiting' WHERE message=101;UPDATE tasks SET state='downloading' WHERE message=103;",
    );
    let result = change(&db, req.clone()).unwrap();
    assert!(change(&db, req).is_err());
    assert_eq!(result["withdrawn"], 3);
    assert_eq!(result["started"], 3);
    assert_eq!(result["decided"], 3);
    assert_eq!(result["protected"], 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE state='cancelled' AND candidate_id IS NULL AND peer=-7 AND message=101"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE peer=-8 AND state='waiting'"
        ),
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE origin='manual' AND message=105"
        ),
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM dispatched_candidates"), 5);
    assert_eq!(count(&db, "SELECT count(*) FROM subscription_routes"), 3);
    assert_eq!(
        query(&db, json!({"peer":"-7","result":"withdrawn"}))["totals"]["withdrawn"],
        4
    );
    println!(
        "B2 denied=rollback; withdrawn=3 (1 queued,2 unstaged); claimed/started/completed=3 protected=1 decided=3; other group intact"
    );
}
#[test]
fn b2_destination_change_invalidates_old_ledger_and_proof() {
    let (_dir, db) = fixture();
    scan(&db, -7, 6);
    sql(&db, QUEUE);
    sql(
        &db,
        "INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,'mark','global','download',0,'none',NULL,'{}',1 FROM discovery_candidates;",
    );
    let result = change(
        &db,
        control(&db, json!({"directory":"new","quality":"720p"}), true),
    )
    .unwrap();
    assert_eq!(result["updated"], 6);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM discovery_candidates WHERE directory='new' AND source='document:1'||message AND rule_revision=1"
        ),
        6
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE state='cancelled' AND candidate_id IS NULL"
        ),
        5
    );
    assert_eq!(count(&db, "SELECT count(*) FROM dispatched_candidates"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM subscription_routes"), 0);
    println!("B2 5 queued+1 pending replanned to 720p; detached=5 dispatched=0 stale proofs=0");
}
#[test]
fn c1_retry_snapshot_and_redaction() {
    let (_dir, db) = fixture();
    scan(&db, -7, 1);
    sql(&db, QUEUE);
    sql(&db,"UPDATE tasks SET state='downloading',attempt=1;UPDATE tasks SET state='failed',reason='synthetic-secret';
        UPDATE tasks SET state='downloading',attempt=2;UPDATE tasks SET state='failed',reason='synthetic-secret';");
    let previous = query(&db, json!({"result":"failed"}));
    sql(
        &db,
        "UPDATE tasks SET state='downloading',attempt=3;UPDATE tasks SET state='completed';",
    );
    let stats = query(&db, json!({}));
    assert_eq!(
        stats["totals"],
        json!({"discovered":1,"matched":1,"completed":1,"failed":0,"waiting":0,"duplicate":0,"review":0,"filtered":0,"withdrawn":0})
    );
    assert_eq!(
        query(
            &db,
            json!({"snapshot":previous["snapshot"],"result":"failed"})
        ),
        previous
    );
    let events = query(&db, json!({"detail":stats["entries"][0]["id"]}));
    assert_eq!(
        events["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["result"] == "failed")
            .map(|e| e["attempt"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [2, 1]
    );
    assert!(!events.to_string().contains("synthetic-secret"));
    assert!(!stats.to_string().contains("synthetic-secret"));
    println!(
        "C1 attempts=1 failed,2 failed,3 completed; discovered/matched/completed=1/1/1; frozen failure still visible; secret hits=0"
    );
}
#[test]
fn c2_midnight_two_groups_and_keyset_pages() {
    let (_dir, db) = fixture();
    scan(&db, -7, 30);
    scan(&db, -8, 2);
    sql(&db,"UPDATE discovery_activity SET first_seen=CASE WHEN message=101 THEN 86399 WHEN message=102 THEN 172800 ELSE 86400 END;
       INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,'mark','global','reuse',0,'exact',1,'{}',1 FROM discovery_candidates;");
    let mut req = json!({"peer":"-7","from":86400,"until":172800,"result":"duplicate"});
    let first = query(&db, req.clone());
    assert_eq!(first["totals"]["duplicate"], 28);
    req["before"] = first["next"].clone();
    req["snapshot"] = first["snapshot"].clone();
    let second = query(&db, req);
    let mut seen = std::collections::HashSet::new();
    for p in [&first, &second] {
        for entry in p["entries"].as_array().unwrap() {
            assert!(seen.insert(entry["id"].clone()));
        }
    }
    assert_eq!(seen.len(), 28);
    assert_eq!(first["entries"].as_array().unwrap().len(), 25);
    assert!(second["next"].is_null());
    assert_eq!(query(&db, json!({}))["totals"]["discovered"], 32);
    assert!(
        db.discovery_activity(
            1,
            serde_json::from_value(json!({"account":"2","generation":2,"result":"discovered"}))
                .unwrap()
        )
        .is_err()
    );
    println!(
        "C2 [86400,172800) group A duplicate=28 distinct pages=25+3; reset=32; wrong account refused"
    );
}
#[test]
fn c3_remove_restore_replay_does_not_duplicate() {
    let (_dir, db) = fixture();
    scan(&db, -7, 1);
    scan(&db, -7, 1);
    sql(
        &db,
        "INSERT INTO tracking_interruptions VALUES(1,-7,2,2,102,101,101,NULL,NULL,NULL);
        UPDATE tracking_interruptions SET restored_at=104,subscription=1,catch_up=1;
        UPDATE tracking_grants SET revision=3 WHERE peer=-7;
        UPDATE discovery_state SET grant_revision=3 WHERE peer=-7;",
    );
    let second = Store::open(&_dir.path().join("test.db")).unwrap();
    let f = db.discovery_fence(1, -7).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let wins = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            barrier.wait();
            commit(&db, f, page(-7, 3, 101)).is_ok()
        });
        barrier.wait();
        usize::from(commit(&second, f, page(-7, 3, 101)).is_ok())
            + usize::from(first.join().unwrap())
    });
    assert_eq!(wins, 1);
    scan(&db, -7, 3);
    assert_eq!(query(&db, json!({}))["totals"]["discovered"], 3);
    let history = query(&db, json!({"detail":1}));
    assert_eq!(history["entries"][0]["reason"], "restoredCatchUp");
    assert_eq!(history["entries"][1]["reason"], "removed");
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM discovery_events WHERE reason='catchUp'"
        ),
        2
    );
    println!(
        "C3 removal and opt-in restoration recorded; concurrent winners=1/2 old=1 catch-up=2 replay=0"
    );
}

#[test]
fn directory_only_recheck_requeues_exactly_once() {
    let (_dir, db) = fixture();
    scan(&db, -7, 1);
    let root: String = db
        .call(|c| Ok(c.query_row("SELECT root FROM catalog_roots", [], |r| r.get(0))?))
        .unwrap();
    let stage = || crate::links::download::stage_test(&db, root.clone()).unwrap();
    assert_eq!(stage(), 1);
    sql(&db, "UPDATE tasks SET attempt=7");
    let result = change(&db, control(&db, json!({"directory":"new"}), true)).unwrap();
    assert_eq!(result["updated"], 1);
    assert_eq!(stage(), 1);
    assert_eq!(stage(), 0);
    let job = db.claim_scoped(1, root.clone(), true).unwrap().unwrap();
    assert_eq!(job.attempt, 8);
    assert!(job.row["path"].as_str().unwrap().starts_with("new/"));
    assert!(db.claim_scoped(1, root, true).unwrap().is_none());
}

#[test]
fn b2_claim_and_edit_serialized_across_connections() {
    let (dir, db) = fixture();
    scan(&db, -7, 2);
    sql(&db, QUEUE);
    sql(
        &db,
        "INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,'mark','global','download',0,'none',NULL,'{}',1 FROM discovery_candidates;",
    );
    let second = Store::open(&dir.path().join("test.db")).unwrap();
    let root: String = db
        .call(|c| Ok(c.query_row("SELECT root FROM catalog_roots", [], |r| r.get(0))?))
        .unwrap();
    let request = control(&db, json!({"mode":"image"}), true);
    let job = second.claim_scoped(1, root.clone(), true).unwrap().unwrap();
    let outcome = change(&db, request).unwrap();
    assert_eq!(outcome["withdrawn"], 1);
    assert_eq!(outcome["started"], 1);
    assert!(second.active(&job).unwrap());
    assert!(second.claim_scoped(1, root, true).unwrap().is_none());
    println!("B2 two connections: claimed first survives=1; edit first blocks later claim=1");
}

#[test]
fn c2_all_seven_drilldowns_match_the_same_snapshot() {
    let (_dir, db) = fixture();
    scan(&db, -7, 6);
    sql(&db, QUEUE);
    sql(&db,"UPDATE tasks SET state='completed' WHERE message IN(101,102);
        UPDATE tasks SET receipt_copy='[\"synthetic-secret\",\"blocked\",1,1,1]' WHERE message=102;
        UPDATE tasks SET state='failed',reason='synthetic-secret' WHERE message=103;
        UPDATE tasks SET state='cooldown',reason='平台等待' WHERE message=104;
        INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,'review','global','review',0,'similar',1,'{}',1 FROM discovery_candidates WHERE message=106;");
    let summary = query(&db, json!({}));
    for (key, expected) in [
        ("discovered", 6),
        ("matched", 6),
        ("completed", 1),
        ("duplicate", 1),
        ("failed", 1),
        ("waiting", 2),
        ("review", 1),
    ] {
        let p = query(&db, json!({"result":key,"snapshot":summary["snapshot"]}));
        assert_eq!(p["totals"][key], expected);
        assert_eq!(p["entries"].as_array().unwrap().len(), expected);
        assert!(!p.to_string().contains("synthetic-secret"));
    }
    println!(
        "C2 discovered=6 matched=6 completed=1 duplicate=1 failed=1 waiting=2 review=1; all seven counts equal drilldown lengths"
    );
}

fn staged_root(db: &Store, expected: usize) -> String {
    let root: String = db
        .call(|c| Ok(c.query_row("SELECT root FROM catalog_roots", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(
        crate::links::download::stage_test(db, root.clone()).unwrap(),
        expected
    );
    root
}

#[test]
fn b2_stage_replan_only_target_group_and_claim_once() {
    let (_dir, db) = fixture();
    scan(&db, -7, 1);
    scan(&db, -8, 1);
    let root = staged_root(&db, 2);
    let other = query(&db, json!({"peer":"-8"}));
    let result = change(
        &db,
        control(&db, json!({"directory":"new","quality":"720p"}), true),
    )
    .unwrap();
    assert_eq!(result["updated"], 1);
    staged_root(&db, 1);
    staged_root(&db, 0);
    assert_eq!(
        query(&db, json!({"peer":"-8"}))["entries"],
        other["entries"]
    );
    let mut jobs = (0..2)
        .map(|_| db.claim_scoped(1, root.clone(), true).unwrap().unwrap().row)
        .collect::<Vec<_>>();
    jobs.sort_by_key(|j| j["peer"].as_str().unwrap().to_owned());
    assert_eq!(jobs[0]["peer"], "-7");
    assert_eq!(jobs[0]["media_id"], "document:1101");
    assert_eq!(jobs[0]["size"], 50);
    assert!(jobs[0]["path"].as_str().unwrap().starts_with("new/-7/"));
    assert_eq!(jobs[1]["peer"], "-8");
    assert_eq!(jobs[1]["media_id"], "document:101");
    assert!(jobs[1]["path"].as_str().unwrap().starts_with("-8/"));
    assert!(db.claim_scoped(1, root, true).unwrap().is_none());
    assert_eq!(query(&db, json!({}))["totals"]["discovered"], 2);
}

#[test]
fn b2_stage_claim_racing_with_withdrawal_is_atomic() {
    let (dir, db) = fixture();
    scan(&db, -7, 1);
    let root = staged_root(&db, 1);
    let second = Store::open(&dir.path().join("test.db")).unwrap();
    let request = control(&db, json!({"mode":"image"}), true);
    let barrier = std::sync::Barrier::new(2);
    let (job, result) = std::thread::scope(|scope| {
        let claim = scope.spawn(|| {
            barrier.wait();
            second.claim_scoped(1, root.clone(), true).unwrap()
        });
        barrier.wait();
        let result = change(&db, request).unwrap();
        (claim.join().unwrap(), result)
    });
    assert_eq!(result["started"], usize::from(job.is_some()));
    assert_eq!(result["withdrawn"], usize::from(job.is_none()));
    if let Some(job) = job {
        assert!(second.active(&job).unwrap());
    } else {
        assert_eq!(query(&db, json!({}))["entries"][0]["reason"], "ruleChanged");
    }
    staged_root(&db, 0);
    assert!(second.claim_scoped(1, root, true).unwrap().is_none());
    println!("B2 concurrent stage claim/edit: {result}");
}

#[test]
fn b3_stage_outcomes_keep_old_receipt_and_respect_queue_fences() {
    use crate::storage::queue::{Control, Stop};
    for reason in ["retry", "platform", "permission", "deleted"] {
        let (dir, db) = fixture();
        scan(&db, -7, 1);
        let root = staged_root(&db, 1);
        let file = dir.path().join("old.mp4");
        std::fs::write(&file, b"old").unwrap();
        let old = file.to_str().unwrap().to_owned();
        db.call(move |c| {
            c.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) VALUES(1,'-7',101,'document:99',?,3,?,0,1)", rusqlite::params![old,"a".repeat(64)])?;
            Ok(())
        }).unwrap();
        let claim = || db.claim_scoped(1, root.clone(), true).unwrap();
        let job = claim().unwrap();
        let id = job.id;
        match reason {
            "retry" => {
                db.network_failure(&job).unwrap();
            }
            "platform" => db.platform_wait(&job, 3600).unwrap(),
            "permission" => assert!(
                db.stop_job(job, Stop::Paused("群组访问暂停".into()))
                    .unwrap()
            ),
            _ => assert!(
                db.stop_job(job, Stop::Skipped("远端已删除".into()))
                    .unwrap()
            ),
        }
        assert_eq!(query(&db, json!({}))["entries"][0]["reason"], reason);
        assert!(claim().is_none());
        staged_root(&db, 0);
        assert_eq!(std::fs::read(file).unwrap(), b"old");
        let old = dir.path().join("old.mp4").to_str().unwrap().to_owned();
        assert!(db.call(move |c| Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM receipts WHERE account=1 AND peer='-7' AND message=101 AND media='document:99' AND path=? AND bytes=3 AND digest=?)",
            rusqlite::params![old,"a".repeat(64)], |r| r.get::<_,bool>(0))?)).unwrap());
        if reason != "deleted" {
            println!("B3 {reason}: no premature claim, old file and receipt intact");
            if reason != "permission" {
                assert!(db.control(1, id, Control::Pause).unwrap());
            }
            sql(
                &db,
                "DELETE FROM platform_wait; UPDATE tasks SET available=0; UPDATE tracked_groups SET permission='lost' WHERE peer=-7;",
            );
            assert!(claim().is_none());
            sql(
                &db,
                "UPDATE tracked_groups SET permission='allowed' WHERE peer=-7;",
            );
            assert!(claim().is_none());
            assert!(db.control(1, id, Control::Resume).unwrap());
            assert_eq!(claim().unwrap().attempt, 2);
        }
    }
}

#[test]
fn b3_confirmed_deletion_rejects_explicit_retry() {
    use crate::storage::queue::{Control, Stop};
    let (_dir, db) = fixture();
    scan(&db, -7, 1);
    let root = staged_root(&db, 1);
    let claim = || db.claim_scoped(1, root.clone(), true).unwrap();
    let job = claim().unwrap();
    let id = job.id;
    assert!(
        db.stop_job(job, Stop::Skipped("远端已删除".into()))
            .unwrap()
    );
    assert!(claim().is_none());
    let retried = db.control(1, id, Control::Retry).unwrap();
    let reclaimed = claim().map(|job| job.attempt);
    assert_eq!((retried, reclaimed), (false, None));
}

#[test]
fn c3_project_only_safe_fields_to_persisted_log_and_all_timelines() {
    let (_dir, db) = fixture();
    scan(&db, -7, 2);
    staged_root(&db, 2);
    sql(&db, "UPDATE tasks SET state='failed',reason='Authorization: Bearer synthetic-secret; session=synthetic-secret' WHERE message=101;
        UPDATE tasks SET state='completed' WHERE message=102;
        UPDATE tasks SET receipt_copy='[\"synthetic-secret\",\"synthetic-secret\",1,1,1]' WHERE message=102;
        INSERT INTO tracking_interruptions VALUES(1,-7,2,2,103,102,102,NULL,NULL,NULL);
        UPDATE tracking_interruptions SET restored_at=104,subscription=1,catch_up=1;");
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tasks WHERE reason LIKE '%synthetic-secret%' OR receipt_copy LIKE '%synthetic-secret%'"
        ),
        2
    );
    db.call(|c| {
        for table in ["discovery_activity", "discovery_events"] {
            let mut statement = c.prepare(&format!("SELECT * FROM {table}"))?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                for i in 0..row.as_ref().column_count() {
                    if let rusqlite::types::ValueRef::Text(text) = row.get_ref(i)? {
                        assert!(!String::from_utf8_lossy(text).contains("synthetic-secret"));
                    }
                }
            }
        }
        Ok(())
    })
    .unwrap();
    let summary = query(&db, json!({}));
    assert_eq!(summary["totals"]["failed"], 1);
    assert_eq!(summary["totals"]["duplicate"], 1);
    assert!(!summary.to_string().contains("synthetic-secret"));
    for row in summary["entries"].as_array().unwrap() {
        let detail = query(
            &db,
            json!({"detail":row["id"],"snapshot":summary["snapshot"]}),
        );
        assert!(detail["next"].is_null());
        assert!(!detail.to_string().contains("synthetic-secret"));
    }
}
