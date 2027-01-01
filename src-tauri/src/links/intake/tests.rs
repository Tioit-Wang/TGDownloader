use super::*;
use crate::storage::catalog::{FileKey, Remote};
use serde_json::json;

mod editions;

fn message(id: i32, source: i32) -> Value {
    json!({"id":id,"date":42,"chat":{"id":"-7","protected":false},"protected":false,"media":{"id":format!("document:{source}"),"name":"clip.mp4","kind":"video","mime":"video/mp4","size":3}})
}
fn empty_catalog() -> (tempfile::TempDir, Store, Ticket, i64) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    db.call(|c| {
        c.execute_batch(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1)",
        )?;
        Ok(())
    })
    .unwrap();
    let generation = db.tracking(1).unwrap().generation;
    let t = db.catalog_ticket(1, -7).unwrap();
    (dir, db, t, generation)
}
fn fixture() -> (tempfile::TempDir, Store, Ticket, i64) {
    let (dir, db, t, generation) = empty_catalog();
    let rows = (1..=18).rev().map(|id| message(id, id)).collect::<Vec<_>>();
    let (page, metadata) = scanned_page(t, json!({"items":rows,"next_cursor":null}), None)
        .unwrap()
        .unwrap();
    let t = db.catalog_commit_preview(t, page, metadata).unwrap();
    (dir, db, t, generation)
}
fn unknown(request: Value) -> Value {
    let rows = request["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| json!({"id":id,"state":"unknown"}))
        .collect::<Vec<_>>();
    json!({"peer":"-7","rows":rows})
}
#[test]
fn historical_batch_preserves_coverage_old_version_and_review_position() {
    let (dir, db, t, g) = fixture();
    let progress = db.catalog_progress(t).unwrap();
    let key = FileKey {
        key: Key {
            message: 18,
            item: 0,
        },
        version: "document:18".into(),
        source: "document:18".into(),
    };
    std::fs::write(dir.path().join("clip.mp4"), b"abc").unwrap();
    db.catalog_attach(
        t,
        key.clone(),
        "clip.mp4".into(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
    )
    .unwrap();
    let t = review_history(&db, t, g, 1, |req| {
        assert_eq!(req["method"], "catalog_review");
        assert_eq!(req["ids"], json!((3..=18).rev().collect::<Vec<_>>()));
        let mut out = unknown(req);
        out["rows"][0] = json!({"id":18,"state":"present","message":message(18,99)});
        out["rows"][0]["message"]["chat"]["protected"] = json!(true);
        out["rows"][0]["message"]["protected"] = json!(true);
        out["rows"][0]["message"]["expiring"] = json!(false);
        out["rows"][1] = json!({"id":17,"state":"deleted"});
        let mut denied = message(16, 16);
        denied["expiring"] = json!(true);
        out["rows"][2] = json!({"id":16,"state":"present","message":denied});
        Ok(out)
    })
    .unwrap();
    assert_eq!(db.catalog_progress(t).unwrap(), progress);
    drop(db);
    let db = Store::open(&dir.path().join("db")).unwrap();
    let feed = db.feed_page(t, None, 120).unwrap();
    assert_eq!(feed["count"], 17);
    let first = &feed["rows"][0]["catalog"];
    assert_eq!(first["version"], "document:99");
    assert_eq!(first["local"], "none");
    assert_eq!(first["previous"][0]["catalog"]["version"], "document:18");
    assert_eq!(
        first["previous"][0]["catalog"]["sources"],
        json!(["document:18"])
    );
    assert!(db.catalog_open_local(t, key).unwrap().is_some());
    assert_eq!(feed["rows"][1]["catalog"]["remote"], "denied");
    assert_eq!(feed["rows"][2]["catalog"]["remote"], "unknown");
    let t = review_history(&db, t, g, 1, |req| {
        assert_eq!(req["ids"], json!([2, 1]));
        Ok(unknown(req))
    })
    .unwrap();
    assert_eq!(db.review_batch(t, g, 1).unwrap()[0].message, 18);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE A8 16+2 rechecked, 1 explicit removal, 17 visible, old file retained, tasks=0"
    );
}
#[test]
fn historical_batch_fences_wrong_peer_partial_and_late_grant() {
    let (_dir, db, t, g) = fixture();
    assert!(review_history(&db, t, g + 1, 1, |_| panic!("stale login requested data")).is_err());
    assert!(review_history(&db, t, g, 1, |_| Err("offline")).is_err());
    for bad in [0, 1, 2, 3] {
        assert!(
            review_history(&db, t, g, 1, |req| {
                let mut out = unknown(req);
                out["rows"][0] = json!({"id":18,"state":"deleted"});
                match bad {
                    0 => out["peer"] = json!("-8"),
                    1 => out["rows"][1]["id"] = json!(18),
                    2 => {
                        out["rows"].as_array_mut().unwrap().pop();
                    }
                    _ => out["rows"][0]["message"] = json!(null),
                }
                Ok(out)
            })
            .is_err()
        );
    }
    assert!(
        review_history(&db, t, g, 1, |req| {
            db.call(|c| {
                c.execute_batch("UPDATE tracked_groups SET revision=revision+1,removed_at=1")?;
                Ok(())
            })
            .unwrap();
            Ok(unknown(req))
        })
        .is_err()
    );
    let cards = db.catalog_list(t, None, None, 120).unwrap();
    assert_eq!(cards.len(), 18);
    assert!(cards.iter().all(|c| c.remote == Remote::Normal));
    assert!(review_history(&db, t, g, 1, |_| panic!("removed requested data")).is_err());
    println!(
        "FIXTURE A8 18 unchanged after offline, wrong peer, wrong id, short batch, contradictory deletion and late removal"
    );
}
#[test]
fn sparse_continuation_uses_inspected_cursor_not_last_match() {
    let (_dir, _db, t, _g) = fixture();
    let raw = json!({"items":[message(30,30)],"next_cursor":22});
    let (page, rows) = scanned_page(t, raw, Some(34)).unwrap().unwrap();
    assert_eq!(page.scanned, Span { lo: 22, hi: 33 });
    assert_eq!(rows.len(), 1);
    let (page, rows) = scanned_page(t, json!({"items":[],"next_cursor":18}), Some(22))
        .unwrap()
        .unwrap();
    assert_eq!(page.scanned, Span { lo: 18, hi: 21 });
    assert!(rows.is_empty());
    assert!(
        scanned_page(t, json!({"items":[],"next_cursor":null}), Some(22))
            .unwrap()
            .is_none()
    );
    assert!(scanned_page(t, json!({"items":[],"next_cursor":22}), Some(22)).is_err());
}

#[test]
fn confirmed_history_end_preserves_existing_media() {
    let (_dir, db, t, _) = empty_catalog();
    let raw = json!({"items":[message(420,42)],"next_cursor":420});
    let (page, rows) = scanned_page(t, raw, None).unwrap().unwrap();
    let t = db.catalog_commit_preview(t, page, rows).unwrap();
    let before = Some(420);
    let mut end = json!({"items":[],"next_cursor":null});
    assert!(scanned_page(t, end.clone(), before).unwrap().is_none());
    assert_eq!(db.catalog_progress(t).unwrap().next, Some(419));
    end["history_end_before"] = json!(420);
    let (page, rows) = scanned_page(t, end.clone(), before)
        .unwrap()
        .expect("confirmed EOF ignored");
    let t = db.catalog_commit_preview(t, page, rows).unwrap();
    let p = db.catalog_progress(t).unwrap();
    assert_eq!((p.next, p.rows), (None, 1));
    assert_eq!(p.covered, vec![Span { lo: 1, hi: 420 }]);
    assert!(scanned_page(t, end.clone(), Some(421)).is_err());
    assert!(scanned_page(t, end.clone(), None).is_err());
    end["next_cursor"] = json!(41);
    assert!(scanned_page(t, end, before).is_err());
}
