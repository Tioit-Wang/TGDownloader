use super::super::*;
use serde_json::{Value, json};
use tempfile::TempDir;

fn sql(db: &Store, statement: &'static str) {
    db.call(move |c| Ok(c.execute_batch(statement)?)).unwrap();
}

fn generation(db: &Store) -> i64 {
    db.call(|c| Ok(c.query_row("SELECT generation FROM login_generation", [], |r| r.get(0))?))
        .unwrap()
}

fn fixture() -> (TempDir, Store, Ticket, i64) {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    sql(
        &db,
        r#"INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES
        (1,-7,'{"title":"A"}',1),(1,-8,'{"title":"B"}',2);
        INSERT INTO scans VALUES(1,-7,'fixture','incremental',42);"#,
    );
    let ticket = db.catalog_ticket(1, -7).unwrap();
    let login = generation(&db);
    (tmp, db, ticket, login)
}

fn dialog(db: &Store, peer: i64) -> Value {
    let raw: String = db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT dialog FROM tracked_groups WHERE account=1 AND peer=?",
                [peer],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    serde_json::from_str(&raw).unwrap()
}

fn count(n: i32) -> Value {
    json!({"peer":"-7","estimate":n})
}

fn coverage(db: &Store, tmp: &TempDir, total: Value, complete: bool) {
    let root = tmp
        .path()
        .canonicalize()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let result = db
        .call(move |c| {
            let q = serde_json::from_value(json!({"peer":"-7","category":"all"})).unwrap();
            search::search(c, 1, &root, q)
        })
        .unwrap();
    assert_eq!(result.get("total"), Some(&total));
    assert_eq!(result["complete"], complete);
    assert_eq!(result["matched"], 1);
}

#[test]
fn search_reopen_and_calibrate() {
    let (tmp, db, initial, login) = fixture();
    let page = Page {
        account: 1,
        peer: -7,
        cursor: None,
        scanned: Span { lo: 3, hi: 4 },
        resources: vec![Resource {
            key: Key {
                message: 4,
                item: 0,
            },
            published: 4,
            kind: Kind::Video,
            title: "fixture.mp4".into(),
            origin: "-7".into(),
            version: "document:4".into(),
            sources: vec![
                Source {
                    source: "document:4".into(),
                    quality: "1080p".into(),
                },
                Source {
                    source: "document:5".into(),
                    quality: "720p".into(),
                },
            ],
        }],
    };
    let rows = vec![
        json!({"message_id":4,"peer":"-7","media_id":"document:4","kind":"video","name":"fixture.mp4","size":40}),
    ];
    let t = db.catalog_commit_preview(initial, page, rows).unwrap();
    let progress = db.catalog_progress(t).unwrap();
    assert_eq!(progress.next, Some(2));
    coverage(&db, &tmp, Value::Null, false);
    db.record_estimate(t, login, 1, count(200)).unwrap();
    assert!(matches!(
        db.record_estimate(initial, login, 1, count(300)),
        Err(Error::StalePage)
    ));
    coverage(&db, &tmp, json!(200), false);
    drop(db);
    let db = Store::open(&tmp.path().join("db")).unwrap();
    coverage(&db, &tmp, json!(200), false);
    assert_eq!(db.catalog_progress(t).unwrap(), progress);
    let scans: Vec<i64> = db
        .call(|c| {
            let mut q = c.prepare("SELECT cursor FROM scans")?;
            Ok(q.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .unwrap();
    assert_eq!(scans, [42]);
    db.catalog_commit(
        t,
        Page {
            account: 1,
            peer: -7,
            cursor: Some(2),
            scanned: Span { lo: 1, hi: 2 },
            resources: vec![],
        },
    )
    .unwrap();
    coverage(&db, &tmp, json!(1), true);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "C1 search unknown -> ~200 -> reopen ~200 -> exact 1 (2 qualities); old page rejected; next=2 cursor=42 tasks=0"
    );
}

#[test]
fn strict_reply_and_clear() {
    let (_tmp, db, t, login) = fixture();
    for n in [0, i32::MAX, 200] {
        db.record_estimate(t, login, 1, count(n)).unwrap();
        assert_eq!(dialog(&db, -7), json!({"title":"A","resourceCount":n}));
    }
    for bad in [
        Value::Null,
        json!([]),
        json!({"peer":"-7"}),
        json!({"peer":"-7","unknown":null}),
        json!({"estimate":3}),
        json!({"peer":"-7","estimate":2,"extra":true}),
        json!({"peer":"-8","estimate":4}),
        json!({"peer":-7,"estimate":3}),
        json!({"peer":"-07","estimate":3}),
        json!({"peer":"7","estimate":3}),
        count(-1),
        json!({"peer":"-7","estimate":2147483648_i64}),
        json!({"peer":"-7","estimate":1.0}),
        json!({"peer":"-7","estimate":true}),
        json!({"peer":"-7","estimate":"2"}),
        json!({"peer":"-7","estimate":{}}),
    ] {
        assert!(matches!(
            db.record_estimate(t, login, 1, bad),
            Err(Error::StalePage)
        ));
        assert_eq!(dialog(&db, -7), json!({"title":"A","resourceCount":200}));
    }
    db.record_estimate(t, login, 1, json!({"peer":"-7","estimate":null}))
        .unwrap();
    assert_eq!(dialog(&db, -7), json!({"title":"A"}));
    assert_eq!(dialog(&db, -8), json!({"title":"B"}));
    println!(
        "C2 0/MAX/200 accepted, 16 malformed or foreign replies rejected, null removed only resourceCount"
    );
}

#[test]
fn permissions_cooldown_removal_and_cancel() {
    let (_tmp, db, t, login) = fixture();
    db.record_estimate(t, login, 1, count(200)).unwrap();
    for change in [
        "INSERT INTO platform_wait VALUES(1,unixepoch()+300)",
        "UPDATE platform_wait SET until_time=unixepoch()-1; UPDATE tracked_groups SET permission='unknown'",
        "UPDATE tracked_groups SET permission='restricted'",
        "UPDATE tracked_groups SET permission='lost'",
        "UPDATE tracked_groups SET permission='allowed',removed_at=unixepoch()",
        "UPDATE tracked_groups SET removed_at=NULL,revision=revision+1",
    ] {
        sql(&db, change);
        assert!(matches!(
            db.record_estimate(t, login, 1, json!({"peer":"-7","estimate":null})),
            Err(Error::StalePage)
        ));
        assert_eq!(dialog(&db, -7)["resourceCount"], 200);
    }
    db.record_estimate(t, login, 2, count(201)).unwrap();
    db.catalog_cancel(1, -7).unwrap();
    assert!(matches!(
        db.record_estimate(t, login, 2, count(202)),
        Err(Error::StalePage)
    ));
    assert_eq!(dialog(&db, -7)["resourceCount"], 201);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "C3 wait/unknown/restricted/lost/removed/restored rejected stale clear; fresh=201; cancelled rejected tasks=0"
    );
}

#[test]
fn account_login_and_directory_fences() {
    let (tmp, db, t, login) = fixture();
    let other = tempfile::tempdir().unwrap();
    for root in [other.path(), tmp.path()] {
        db.catalog_select_root(1, root).unwrap();
        assert!(matches!(
            db.record_estimate(t, login, 1, count(200)),
            Err(Error::StalePage)
        ));
    }
    let t = db.catalog_ticket(1, -7).unwrap();
    db.register(2, "b".repeat(64)).unwrap();
    assert!(matches!(
        db.record_estimate(t, generation(&db), 1, count(201)),
        Err(Error::StalePage)
    ));
    sql(&db, "INSERT INTO signed_out VALUES(1,0)");
    assert!(matches!(
        db.record_estimate(t, generation(&db), 1, count(202)),
        Err(Error::WrongAccount)
    ));
    sql(
        &db,
        "INSERT INTO signed_out VALUES(2,0); DELETE FROM signed_out WHERE account=1",
    );
    assert!(matches!(
        db.record_estimate(t, login, 1, count(203)),
        Err(Error::StalePage)
    ));
    assert_eq!(dialog(&db, -7), json!({"title":"A"}));
    db.record_estimate(t, generation(&db), 1, count(204))
        .unwrap();
    assert_eq!(dialog(&db, -7)["resourceCount"], 204);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("C4 root A-B-A, dual active, wrong account, old login rejected; fresh=204 tasks=0");
}
