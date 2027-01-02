use super::*;
use crate::links::discovery::commit;
use crate::storage::discovery::{Control, Fence as Scan};
fn fixture(replacement: bool) -> (tempfile::TempDir, Store) {
    let (dir, db, f) = setup();
    db.change_grant(
        f,
        Choice {
            enabled: true,
            replacement,
            ..OFF
        },
        Some(100),
    )
    .unwrap();
    sql(&db, "UPDATE tracking_grant_scope SET activated_at=100");
    (dir, db)
}
fn fence(db: &Store) -> Scan {
    db.discovery_fence(1, -7).unwrap()
}
fn snapshot(db: &Store) -> Value {
    serde_json::to_value(db.discovery_state(1).unwrap()).unwrap()["groups"][0].clone()
}
fn keys(db: &Store) -> Vec<i32> {
    db.call(|db| {
        Ok(db
            .prepare("SELECT message FROM discovery_candidates ORDER BY message")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    })
    .unwrap()
}
fn page(lo: i32, hi: i32) -> Value {
    let items=(lo..=hi).rev().map(|id|json!({"id":id,"date":id,"chat":{"id":"-7","protected":false},"protected":false,"text":"Clip","media":{"id":format!("document:{id}"),"name":"a.mp4","kind":"video","mime":"video/mp4","size":100,"duration":30,"width":1920,"height":1080}})).collect::<Vec<_>>();
    json!({"items":items,"next_cursor":if lo==1{None}else{Some(lo)}})
}
fn browse(db: &Store, lo: i32, hi: i32, before: Option<i32>) {
    let ticket = db.catalog_ticket(1, -7).unwrap();
    let (p, rows) = crate::links::intake::scanned_page(ticket, page(lo, hi), before)
        .unwrap()
        .unwrap();
    db.catalog_commit_preview(ticket, p, rows).unwrap();
}
fn action(db: &Store, action: &str, head: Option<i32>) -> Result<crate::storage::discovery::State> {
    let f = fence(db);
    let control:Control=serde_json::from_value(json!({"account":"1","generation":f.generation,"peer":"-7","revision":f.revision,"grantRevision":f.grant,"action":action})).unwrap();
    db.discovery_control(1, control, head.map(|n| (f, n)))
}
#[test]
fn a1_history_only_and_permission_fences() {
    let (_dir, db) = fixture(false);
    for (lo, hi) in [(76, 100), (51, 75), (26, 50), (1, 25)] {
        browse(&db, lo, hi, (hi != 100).then_some(hi + 1))
    }
    let ticket = db.catalog_ticket(1, -7).unwrap();
    assert_eq!(db.catalog_progress(ticket).unwrap().rows, 100);
    assert!(keys(&db).is_empty());
    assert_eq!(snapshot(&db)["watermark"], 100);
    let mut raw = page(99, 104);
    raw["items"][0]["date"] = json!(98);
    raw["items"][1]["protected"] = json!(true);
    raw["items"][1]["expiring"] = json!(false);
    let f = fence(&db);
    assert!(commit(&db, f, json!({"items":[],"next_cursor":null})).is_err());
    assert!(!commit(&db, f, raw.clone()).unwrap());
    assert_eq!(keys(&db), [101, 102, 103]);
    assert!(commit(&db, f, raw.clone()).is_err());
    assert!(!commit(&db, fence(&db), raw).unwrap());
    let current = fence(&db);
    sql(&db, "UPDATE tracked_groups SET permission='lost'");
    assert!(commit(&db, current, page(105, 106)).is_err());
    assert!(db.discovery_fence(1, -7).is_err());
    assert_eq!(keys(&db), [101, 102, 103]);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T4 A1 baseline=100 browse=100 watermark=104 eligible=101,102,103 protected=103 old-date=104 lost=rejected jobs=0"
    );
}
#[test]
fn a2_three_pages_abort_restart_duplicate_hint() {
    let (dir, db) = fixture(false);
    let first = fence(&db);
    assert!(commit(&db, first, page(107, 109)).unwrap());
    assert!(commit(&db, first, page(107, 109)).is_err());
    let second = fence(&db);
    assert_eq!(second.cursor, Some(107));
    sql(
        &db,
        "CREATE TEMP TRIGGER fail_page BEFORE UPDATE ON discovery_state BEGIN SELECT RAISE(ABORT,'fixture'); END",
    );
    assert!(commit(&db, second, page(104, 106)).is_err());
    assert_eq!(fence(&db), second);
    assert_eq!(keys(&db), [107, 108, 109]);
    assert_eq!(snapshot(&db)["watermark"], 100);
    drop(db);
    let db = Store::open(&dir.path().join("fixture.db")).unwrap();
    assert_eq!(fence(&db), second);
    assert!(commit(&db, second, page(104, 106)).unwrap());
    assert_eq!(fence(&db).cursor, Some(104));
    assert_eq!(snapshot(&db)["watermark"], 100);
    assert!(!commit(&db, fence(&db), page(101, 103)).unwrap());
    assert_eq!(snapshot(&db)["watermark"], 109);
    assert!(!commit(&db, fence(&db), page(101, 109)).unwrap());
    assert_eq!(keys(&db), (101..=109).collect::<Vec<_>>());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T4 A2 before=107,108,109 cursor=107 abort=unchanged reopen=107 next=104 watermark=100/100/109 after=101..109 unique=9 jobs=0"
    );
}
#[test]
fn a3_pause_browse_skip_catchup_and_preserve_prior_gap() {
    for skip in [false, true] {
        let (dir, db) = fixture(false);
        let late = fence(&db);
        action(&db, "pause", Some(102)).unwrap();
        assert!(commit(&db, late, page(101, 104)).is_err());
        assert!(commit(&db, fence(&db), page(101, 104)).is_err());
        browse(&db, 100, 104, None);
        assert_eq!(
            db.catalog_progress(db.catalog_ticket(1, -7).unwrap())
                .unwrap()
                .covered[0]
                .hi,
            104
        );
        assert_eq!(snapshot(&db)["watermark"], 100);
        assert!(!db.index_paused(1, -7).unwrap());
        assert!(keys(&db).is_empty());
        assert!(action(&db, "resumeSkip", Some(101)).is_err());
        assert_eq!(snapshot(&db)["paused"], true);
        action(
            &db,
            if skip { "resumeSkip" } else { "resumeCatchUp" },
            Some(104),
        )
        .unwrap();
        action(&db, "pauseIndex", None).unwrap();
        drop(db);
        let db = Store::open(&dir.path().join("fixture.db")).unwrap();
        assert!(db.index_paused(1, -7).unwrap());
        assert!(!commit(&db, fence(&db), page(99, 105)).unwrap());
        let expected = if skip {
            vec![101, 102, 105]
        } else {
            vec![101, 102, 103, 104, 105]
        };
        assert_eq!(keys(&db), expected);
        action(&db, "resumeIndex", None).unwrap();
        assert!(!db.index_paused(1, -7).unwrap());
        assert_eq!(db.task_count(1).unwrap(), 0);
        println!(
            "FIXTURE T4 A3 baseline=100 pause=102 browse=104 watermark=100 resume=104 skip={skip} reopen keys={expected:?} watermark=105 index=independent jobs=0"
        );
    }
}
#[test]
fn a1_override_inherit_filter_and_safe_directory() {
    let (_dir, db, f) = setup();
    let mut rule = json!({"mode":"inherit","quality":"720p","minBytes":50,"maxBytes":60,"minSeconds":20,"maxSeconds":40,"minHeight":720,"include":["CLIP"],"exclude":["omit"],"directory":"clips/sub"});
    for bad in [
        "../dir", "/abs", "C:/x", "a//b", "foo .", "NUL.mp4", "lpt1", "x:stream", "a/./b",
    ] {
        let mut value = rule.clone();
        value["directory"] = json!(bad);
        let rule = serde_json::from_value::<Rule>(value).unwrap();
        assert!(db.commit_grant(f, ON, Some(100), Some(Some(rule))).is_err());
        assert_eq!(rows(&db), (0, 0, 0, 0));
    }
    let input = json!({"account":"1","peer":"-7","root":"fixture","generation":f.generation,"rootEpoch":1,"revision":1,"grantRevision":0,"choice":{"enabled":true,"mode":"all","replacement":false},"rules":rule});
    let r: Request = serde_json::from_value(input.clone()).unwrap();
    db.commit_grant(f, r.choice, Some(100), r.rules).unwrap();
    let mut null = input.clone();
    null["rules"] = Value::Null;
    assert!(matches!(
        serde_json::from_value::<Request>(null).unwrap().rules,
        Some(None)
    ));
    sql(&db, "UPDATE tracking_grant_scope SET activated_at=100");
    assert_eq!(snapshot(&db)["rules"], rule);
    let old = fence(&db);
    rule["mode"] = json!("video");
    rule["directory"] = json!("other");
    let change = || {
        serde_json::from_value::<Control>(json!({"account":"1","generation":f.generation,"action":"global","revision":0,"rules":rule})).unwrap()
    };
    db.discovery_control(1, change(), None).unwrap();
    assert!(db.discovery_control(1, change(), None).is_err());
    assert!(commit(&db, old, page(101, 102)).is_err());
    let mut raw = page(101, 106);
    for m in raw["items"].as_array_mut().unwrap() {
        let id = m["id"].as_i64().unwrap();
        m["media"]["variants"] = json!([{"media_id":format!("document:{}",1000+id),"width":1280,"height":720,"mime":"video/mp4","size":55}]);
    }
    raw["items"][0]["text"] = json!("Clip OMIT");
    raw["items"][1]["text"] = json!("other");
    raw["items"][2]["media"]["duration"] = json!(41);
    raw["items"][3]["media"]["variants"][0]["size"] = json!(49);
    raw["items"][4]["media"]["variants"][0]["height"] = json!(480);
    commit(&db, fence(&db), raw).unwrap();
    assert_eq!(keys(&db), [101]);
    let selected: (String, String, String, i64) = db
        .call(|db| {
            Ok(db.query_row(
                "SELECT version,source,directory,rule_revision FROM discovery_candidates",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?)
        })
        .unwrap();
    assert_eq!(
        selected,
        (
            "document:101".into(),
            "document:1101".into(),
            "clips/sub".into(),
            1
        )
    );
    println!(
        "FIXTURE T4 A1 9 unsafe paths rollback; direct rules/explicit null; global CAS; 6 items => 1 candidate source=1101 quality=720p directory=relative"
    );
}
#[test]
fn a1_replacement_opt_in_version_and_local_dedup() {
    for (enabled, local, want) in [(false, false, 0), (true, true, 0), (true, false, 1)] {
        let (_dir, db) = fixture(enabled);
        browse(&db, 99, 100, None);
        let mut raw = page(99, 100);
        raw["items"][0]["media"]["id"] = json!("document:999");
        raw["items"][0]["edit_date"] = json!(110);
        let ticket = db.catalog_ticket(1, -7).unwrap();
        let (p, r) = crate::links::intake::scanned_page(ticket, raw.clone(), None)
            .unwrap()
            .unwrap();
        db.catalog_commit_preview(ticket, p, r).unwrap();
        if local {
            sql(
                &db,
                "INSERT INTO catalog_files SELECT id,current_version,current_version,'root','fixture','hash',0 FROM catalog_items WHERE message=100",
            )
        }
        for _ in 0..2 {
            commit(&db, fence(&db), raw.clone()).unwrap();
        }
        assert_eq!(keys(&db).len(), want);
        assert_eq!(db.task_count(1).unwrap(), 0);
        if want == 1 {
            assert!(db.call(|db|Ok(db.prepare("SELECT 1 FROM discovery_candidates WHERE event IS NOT NULL AND version='document:999' AND message=100")?.exists([])?)).unwrap());
        }
        println!(
            "FIXTURE T4 A1 replacement enabled={enabled} existing={local} replayed twice candidates={want} tasks=0"
        );
    }
}
#[test]
fn a1_synthetic_ipc_denied_and_platform_wait_preserves_progress() {
    let (_dir, db) = fixture(false);
    let old = fence(&db);
    for mode in ["groups", "flood"] {
        let mut worker = crate::ipc::tests::open(mode).unwrap();
        let result = crate::links::discovery::verified_history(
            &mut worker,
            &db,
            old,
            json!({"method":"history","peer":"-7"}),
        );
        assert!(result.is_err());
        assert_eq!(db.cooling(1).unwrap(), mode == "flood");
        assert_eq!(snapshot(&db)["watermark"], 100);
        if mode == "groups" {
            // A missing dialog is inconclusive. Verify the newly enforced
            // retry gate, then advance this isolated clock before injecting flood.
            let row = &db.tracking(1).unwrap().groups[0];
            assert_eq!(row.permission, "allowed");
            assert_eq!(row.access_status.as_deref(), Some("unavailable"));
            assert!(db.access_guard(1, -7).is_err());
            sql(
                &db,
                "UPDATE access_checks SET retry=unixepoch()-1 WHERE account=1 AND peer=-7",
            );
            db.access_guard(1, -7).unwrap();
        }
    }
    assert!(commit(&db, old, page(101, 102)).is_err());
    assert!(keys(&db).is_empty());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T4 A1 Node IPC wrong-dialog and platform-wait: no history commit, cooling persisted, watermark=100 jobs=0"
    );
}
#[test]
fn a3_skip_exact_boundary_and_late_pre_pause_result() {
    let (_dir, db) = fixture(false);
    let before = fence(&db);
    action(&db, "pause", Some(100)).unwrap();
    action(&db, "resumeSkip", Some(110)).unwrap();
    assert_eq!(snapshot(&db)["watermark"], 110);
    assert!(commit(&db, before, page(101, 111)).is_err());
    commit(&db, fence(&db), page(100, 111)).unwrap();
    assert_eq!(keys(&db), [111]);
    action(&db, "pause", Some(111)).unwrap();
    action(&db, "resumeCatchUp", Some(114)).unwrap();
    commit(&db, fence(&db), page(100, 114)).unwrap();
    assert_eq!(keys(&db), [111, 112, 113, 114]);
    println!(
        "FIXTURE T4 A3 exact pause=100 skip=110 next=111 catch-up=(111,114] late result rejected"
    );
}

#[test]
fn a3_pausing_index_blocks_warm_revalidation_not_active_or_subscription() {
    let (_dir, db) = fixture(false);
    assert!(db.browse_scope(1, -7, None, true).is_ok());
    action(&db, "pauseIndex", None).unwrap();
    assert!(db.browse_scope(1, -7, None, true).is_err());
    assert!(db.browse_scope(1, -7, None, false).is_ok());
    browse(&db, 100, 101, None);
    commit(&db, fence(&db), page(100, 101)).unwrap();
    assert_eq!(keys(&db), [101]);
    action(&db, "resumeIndex", None).unwrap();
    assert!(db.browse_scope(1, -7, None, true).is_ok());
    assert_eq!(snapshot(&db)["watermark"], 101);
    println!(
        "FIXTURE T4-A3 warm before/paused/resumed=1/0/1, manual browse and P3 allowed; candidate=101"
    );
}

#[test]
fn a2_passive_ipc_hints_intersect_current_grants_and_never_advance_history() {
    use crate::links::discovery::watch::eligible;
    let (dir, db) = fixture(false);
    sql(&db, "INSERT INTO account_proxy VALUES(1,7890);");
    let g = fence(&db).generation;
    let current = || eligible(&db, 1, g, dir.path(), 7890).unwrap();
    let scope = current();
    assert!(eligible(&db, 1, g + 1, dir.path(), 7890).is_err());
    assert!(eligible(&db, 1, g, dir.path(), 7891).is_err());
    assert!(eligible(&db, 2, g, dir.path(), 7890).is_err());
    assert!(eligible(&db, 1, g, dir.path().parent().unwrap(), 7890).is_err());
    let mut client = crate::ipc::tests::open("discovery-hints").unwrap();
    let mut drain =
        || crate::links::query(&mut client, json!({"method":"discovery_hints"})).unwrap();
    let first = drain();
    assert_eq!(scope.filter(first.clone()).unwrap(), ["-7"]);
    assert!(scope.filter(drain()).unwrap().is_empty());
    for bad in [
        json!(["-07"]),
        json!([1]),
        json!(["1"]),
        json!(["-7", null]),
        json!(vec!["-7"; 513]),
    ] {
        assert!(scope.filter(bad).is_err());
    }
    assert!(keys(&db).is_empty());
    assert_eq!(snapshot(&db)["watermark"], 100);
    action(&db, "pause", Some(100)).unwrap();
    assert!(current().filter(first.clone()).unwrap().is_empty());
    action(&db, "resumeCatchUp", Some(101)).unwrap();
    assert_ne!(scope, current());
    assert_eq!(current().filter(first.clone()).unwrap(), ["-7"]);
    commit(&db, fence(&db), page(100, 101)).unwrap();
    assert_eq!(keys(&db), [101]);
    sql(&db, "UPDATE tracked_groups SET permission='lost'");
    assert!(current().filter(first.clone()).unwrap().is_empty());
    sql(
        &db,
        "UPDATE tracked_groups SET permission='allowed',removed_at=100",
    );
    assert!(current().filter(first).unwrap().is_empty());
    db.scan_wait(1, 120).unwrap();
    assert!(eligible(&db, 1, g, dir.path(), 7890).is_err());
    println!(
        "FIXTURE T4-A2 local IPC drain=3->1->0, watermark=100, history only=101, pause/removed/lost/ABA/wrong account+root+generation+proxy/wait denied"
    );
}

fn plan_d_enqueue(db: &Store, root: &str) -> usize {
    use crate::storage::routing::{Decision, route};
    let root = root.to_owned();
    db.call(move |c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let candidates = tx
            .prepare("SELECT rowid,message,source FROM discovery_candidates ORDER BY message")?
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i32>(1)?, r.get::<_, String>(2)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut count = 0;
        for (id, message, source) in candidates {
            assert!(matches!(route(&tx, id)?, Decision::Download { .. }));
            let item = json!({"peer":"-7","message_id":message,"media_id":source,"size":100,"path":format!("-7/{message}.mp4")});
            count += Store::insert_from(&tx, 1, &root, vec![item], "subscription", Some(id))?;
        }
        tx.commit()?;
        Ok(count)
    })
    .unwrap()
}

#[test]
fn plan_d_100_plus_2_manual_task_restart_replay() {
    let (dir, db) = fixture(false);
    for (lo, hi) in [(76, 100), (51, 75), (26, 50), (1, 25)] {
        browse(&db, lo, hi, (hi != 100).then_some(hi + 1));
    }
    let root: String = db
        .call(|c| {
            Ok(
                c.query_row("SELECT root FROM catalog_roots WHERE account=1", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    let manual =
        json!({"peer":"-7","message_id":99,"media_id":"document:99","size":100,"path":"-7/99.mp4"});
    assert_eq!(db.enqueue(1, root.clone(), vec![manual]).unwrap(), 1);
    let manual_row = |db: &Store| {
        db.queue_rows(1, root.clone())
            .unwrap()
            .into_iter()
            .find(|r| r["message"] == 99)
            .unwrap()
    };
    let manual_before = manual_row(&db);
    assert_eq!(manual_before["origin"], "manual");
    assert_eq!(manual_before["state"], "waiting");
    assert_eq!(manual_before["attempt"], 0);
    assert!(keys(&db).is_empty());
    assert_eq!(snapshot(&db)["watermark"], 100);
    assert_eq!(db.task_count(1).unwrap(), 1);

    let raw = page(99, 102);
    let old = fence(&db);
    assert!(!commit(&db, old, raw.clone()).unwrap());
    assert!(commit(&db, old, raw.clone()).is_err());
    assert!(!commit(&db, fence(&db), raw.clone()).unwrap());
    assert_eq!(keys(&db), [101, 102]);
    assert_eq!(snapshot(&db)["watermark"], 102);
    assert_eq!(plan_d_enqueue(&db, &root), 2);
    assert_eq!(manual_row(&db), manual_before);
    assert_eq!(db.task_count(1).unwrap(), 3);

    drop(db);
    let db = Store::open(&dir.path().join("fixture.db")).unwrap();
    assert!(commit(&db, old, raw.clone()).is_err());
    let before_replay_tasks = db
        .call(|c| {
            Ok(c.prepare(
                "SELECT printf('%d/%d/%d/%s',account,peer,message,media) FROM tasks ORDER BY message",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?)
        })
        .unwrap();
    let before_replay_rows = db.queue_rows(1, root.clone()).unwrap();
    assert!(!commit(&db, fence(&db), raw).unwrap());
    assert_eq!(plan_d_enqueue(&db, &root), 0);

    let candidates = keys(&db);
    let tasks = db
        .call(|c| {
            Ok(c.prepare(
                "SELECT printf('%d/%d/%d/%s',account,peer,message,media) FROM tasks ORDER BY message",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?)
        })
        .unwrap();
    let rows = db.queue_rows(1, root.clone()).unwrap();
    let manual_after = rows.iter().find(|r| r["message"] == 99).unwrap();
    assert_eq!(candidates, [101, 102]);
    assert_eq!(
        tasks,
        [
            "1/-7/99/document:99",
            "1/-7/101/document:101",
            "1/-7/102/document:102"
        ]
    );
    assert_eq!(tasks, before_replay_tasks);
    assert_eq!(rows, before_replay_rows);
    assert_eq!(manual_after, &manual_before);
    assert_eq!(snapshot(&db)["watermark"], 102);
    let details: Vec<(i32, String, Option<i64>, String, i64, bool)> = db
        .call(|c| {
            Ok(c.prepare(
                "SELECT message,origin,candidate_id,state,attempt,write_authorized FROM tasks ORDER BY message",
            )?
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .unwrap();
    assert_eq!(details.len(), 3);
    assert_eq!(
        details[0],
        (99, "manual".into(), None, "waiting".into(), 0, true)
    );
    assert_eq!(details[1].0, 101);
    assert_eq!(details[2].0, 102);
    for (message, origin, candidate, state, attempt, authorized) in &details[1..] {
        assert!(matches!(*message, 101 | 102));
        assert_eq!(origin, "subscription");
        assert!(candidate.is_some());
        assert_eq!(state, "waiting");
        assert_eq!(*attempt, 0);
        assert!(*authorized);
    }
    let linked: i64 = db
        .call(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM tasks t JOIN discovery_candidates d ON d.rowid=t.candidate_id AND d.account=t.account AND d.peer=t.peer AND d.message=t.message AND d.source=t.media WHERE t.origin='subscription'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(linked, 2);
    println!(
        "FIXTURE PLAN-D baseline=100 manual99=waiting candidates={candidates:?} tasks={tasks:?} replay=0 manual=unchanged watermark=102"
    );
}

mod interruption;
