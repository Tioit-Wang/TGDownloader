use super::*;
use crate::storage::dispatch::{Signal, Work::*};
use serde_json::{Value, json};
use std::time::Duration;

fn sql(db: &Store, stmt: &'static str) {
    db.call(move |c| Ok(c.execute_batch(stmt)?)).unwrap()
}
fn setup() -> (tempfile::TempDir, Store, Scope, Dispatcher, Instant) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let s = Scope {
        account: 1,
        generation: 2,
        root: dir.path().to_str().unwrap().into(),
        canonical: dir.path().canonicalize().unwrap().to_str().unwrap().into(),
    };
    sql(
        &db,
        r#"INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES
    (1,-1,'{"title":"甲"}',1),(1,-2,'{"resourceCount":80}',2),(1,-3,'{}',3);
    INSERT INTO catalog_groups(id,account,peer) VALUES(1,1,-1),(2,1,-2),(3,1,-3);"#,
    );
    let now = Instant::now();
    let mut d = Dispatcher::new(now);
    d.signal(&db, 1, 2, Signal::Activity, now).unwrap();
    (dir, db, s, d, now + Duration::from_secs(61))
}
fn view(db: &Store, s: &Scope, d: &Dispatcher) -> Value {
    let mut snapshot = db.sync_snapshot(s).unwrap();
    snapshot.rates(db, d, s);
    serde_json::to_value(snapshot).unwrap()
}
#[test]
fn count_current_identities_calibrate_only_after_gap_closes() {
    let (_dir, db, s, mut d, _) = setup();
    sql(&db,"INSERT INTO catalog_ranges VALUES(2,1,3),(2,6,8),(3,1,9);
    INSERT INTO catalog_items(id,scope,message,item,published,kind,title,origin,current_version,remote) VALUES
    (1,2,7,0,0,'video','','','v','normal'),(2,2,7,1,0,'image','','','v','normal'),(3,2,8,0,0,'image','','','v','deleted'),(4,2,6,0,0,'image','','','v','normal');
    INSERT INTO preview_blob VALUES(1,'a','a.bin',200);");
    let k = stats::key(&s);
    db.call(move |c| {
        let key = |item| json!([k, "-2", 7, item, "v", "source", 50, null, "video"]).to_string();
        for r in [
            key(0),
            json!([key(0), "photo-v1", 1]).to_string(),
            json!([key(1), "photo-v1", 2]).to_string(),
            json!([k, "-2", 6, 0, "old"]).to_string(),
            json!(["other", "-2", 6, 0, "v"]).to_string(),
            "malformed".into(),
        ] {
            c.execute(
                "INSERT INTO preview_ref VALUES(1,'-2',?,'cover','jpeg','a',0)",
                [r],
            )?;
        }
        Ok(())
    })
    .unwrap();
    db.speed.report(1, &s.root, 0, 500);
    db.speed.report(2, &s.root, 1, 700);
    db.speed.report(1, "other", 2, 800);
    d.idle_cover_payload(1, 2, 400, Instant::now());
    d.idle_metadata(
        1,
        2,
        crate::links::idle::meter::Receipt::history(None),
        Instant::now(),
    );
    let v = view(&db, &s, &d);
    let g = &v["groups"];
    assert_eq!(g[0]["total"], Value::Null);
    assert_eq!(g[1]["indexed"], 3);
    assert_eq!(g[1]["covers"], 2);
    assert_eq!(g[1]["total"], 80);
    assert_eq!(g[1]["estimate"], true);
    assert_eq!(g[2]["total"], 0);
    assert_eq!(v["downloadBps"], 500);
    assert_eq!(v["backgroundBps"], 100);
    assert!(v["playbackBps"].is_null());
    sql(
        &db,
        "DELETE FROM catalog_ranges WHERE scope=2; INSERT INTO catalog_ranges VALUES(2,1,8),(1,1,9);",
    );
    let after = view(&db, &s, &d);
    assert_eq!(after["groups"][0]["total"], 0);
    assert_eq!(after["groups"][1]["total"], 3);
    assert_eq!(after["groups"][1]["estimate"], false);
    assert!(after["sequence"].as_u64() > v["sequence"].as_u64());
}
#[test]
fn pause_cancels_inflight_and_global_resume_preserves_local_and_cooling() {
    let (_dir, db, s, mut d, t) = setup();
    let file =
        json!({"peer":"-1","message_id":10,"media_id":"photo:1","size":3,"path":"-1/10.jpg"});
    db.enqueue(1, s.root.clone(), vec![file]).unwrap();
    let _job = db.claim_next(1, s.root.clone()).unwrap().unwrap();
    let before = db.queue_rows(1, s.root.clone()).unwrap();
    assert_eq!(before.len(), 1);
    d.signal(&db, 1, 2, Signal::Tick, t).unwrap();
    let l = d.claim(&db, t, |p, _| p == -1).unwrap().unwrap();
    db.sync_control(&mut d, &s, Action::Pause, Some(-1))
        .unwrap();
    assert!(!d.current(&l));
    for w in [History, Water, SyncAll, IdleCover(1)] {
        assert!(d.enqueue(&db, 1, 2, -1, w, t).is_err());
    }
    d.enqueue(&db, 1, 2, -1, Screen, t).unwrap();
    db.sync_control(&mut d, &s, Action::PauseAll, None).unwrap();
    assert_eq!(view(&db, &s, &d)["paused"], true);
    assert!(db.sync_paused(1, -2).unwrap());
    assert!(!db.sync_paused(2, -2).unwrap());
    db.scan_wait(1, 60).unwrap();
    assert_eq!(
        view(&db, &s, &d)["groups"][0]["reasons"],
        json!(["本群已暂停", "全部已暂停", "平台冷却中"])
    );
    db.sync_control(&mut d, &s, Action::ResumeAll, None)
        .unwrap();
    let v = view(&db, &s, &d);
    assert_eq!(v["paused"], false);
    assert_eq!(v["groups"][0]["paused"], true);
    assert_eq!(v["groups"][1]["reason"], "平台冷却中");
    assert_eq!(
        v["groups"][0]["reasons"],
        json!(["本群已暂停", "平台冷却中"])
    );
    assert!(d.claim(&db, t, |_, _| true).unwrap().is_none());
    db.sync_control(&mut d, &s, Action::Resume, Some(-1))
        .unwrap();
    assert!(!d.current(&l));
    assert_eq!(
        view(&db, &s, &d)["groups"][0]["reasons"],
        json!(["平台冷却中"])
    );
    assert!(db.tracking(1).unwrap().groups.iter().all(|r| !r.subscribed));
    assert_eq!(db.queue_rows(1, s.root.clone()).unwrap(), before);
}
#[test]
fn priority_changes_existing_order_not_foreground_or_readiness() {
    let (_dir, db, s, mut d, t) = setup();
    for (p, w) in [(-1, First), (-2, History), (-3, Screen)] {
        d.enqueue(&db, 1, 2, p, w, t).unwrap();
    }
    db.sync_control(&mut d, &s, Action::Prioritize, Some(-2))
        .unwrap();
    assert_eq!(view(&db, &s, &d)["groups"][1]["priority"], true);
    let front = d.claim(&db, t, |_, _| true).unwrap().unwrap();
    assert_eq!(front.work(), Screen);
    d.abandon(&front);
    let l = d.claim(&db, t, |_, _| true).unwrap().unwrap();
    assert_eq!(l.ticket().peer, -2);
    d.abandon(&l);
    d.enqueue(&db, 1, 2, -2, History, t).unwrap();
    let next = d
        .claim(&db, t + Duration::from_secs(5), |p, _| p != -2)
        .unwrap()
        .unwrap();
    assert_eq!(next.ticket().peer, -1);
}
#[test]
fn stale_scope_or_invalid_action_never_changes_controls() {
    let (_dir, db, s, mut d, _) = setup();
    for bad in [
        Scope {
            generation: 3,
            ..s.clone()
        },
        Scope {
            account: 2,
            ..s.clone()
        },
        Scope {
            canonical: "other".into(),
            ..s.clone()
        },
    ] {
        assert!(db.sync_snapshot(&bad).is_err());
        assert!(
            db.sync_control(&mut d, &bad, Action::PauseAll, None)
                .is_err()
        );
    }
    for (a, p) in [
        (Action::Pause, None),
        (Action::PauseAll, Some(-1)),
        (Action::Prioritize, Some(-90)),
    ] {
        assert!(db.sync_control(&mut d, &s, a, p).is_err());
    }
    assert!(!db.sync_paused(1, -1).unwrap());
    db.sync_control(&mut d, &s, Action::Pause, Some(-1))
        .unwrap();
    sql(
        &db,
        "UPDATE tracked_groups SET removed_at=unixepoch() WHERE peer=-1;",
    );
    assert!(!db.sync_paused(1, -1).unwrap());
    assert_eq!(view(&db, &s, &d)["groups"].as_array().unwrap().len(), 2);
}
