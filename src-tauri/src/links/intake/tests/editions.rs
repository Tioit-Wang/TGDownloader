use super::*;
use sha2::{Digest, Sha256};
use std::fs;

fn video(main: i32, edited: i64) -> Value {
    let mut m = message(7, main);
    m["text"] = json!(format!("caption {edited}"));
    m["edit_date"] = json!(edited);
    m["media"]["width"] = json!(1280);
    m["media"]["height"] = json!(720);
    m
}

fn scan(db: &Store, t: Ticket, m: Value) -> Ticket {
    let (page, rows) = scanned_page(t, json!({"items":[m],"next_cursor":null}), None)
        .unwrap()
        .unwrap();
    assert_eq!(page.resources[0].version, rows[0]["media_id"]);
    db.catalog_commit_preview(t, page, rows).unwrap()
}

fn review(db: &Store, t: Ticket, generation: i64, m: Value) -> Ticket {
    review_history(db, t, generation, 1, |req| {
        assert_eq!(req["ids"], json!([7]));
        Ok(json!({"peer":"-7","rows":[{"id":7,"state":"present","message":m}]}))
    })
    .unwrap()
}

fn card(db: &Store, t: Ticket) -> Value {
    let page = db.feed_page(t, None, 10).unwrap();
    assert_eq!(page["count"], 1);
    page["rows"][0].clone()
}

#[test]
fn timestamps_follow_message_not_filtered_position() {
    let (_dir, _db, t, _) = empty_catalog();
    let mut protected = message(8, 4);
    protected["protected"] = json!(true);
    protected["edit_date"] = json!(90);
    let raw = json!({"items":[protected,video(1,50),message(6,3)],"next_cursor":null});
    let (page, rows) = scanned_page(t, raw, None).unwrap().unwrap();
    assert_eq!(page.scanned, Span { lo: 6, hi: 8 });
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["message_id"], 7);
    assert_eq!(rows[0]["edit_date"], 50);
    assert!(rows[1].get("edit_date").is_none());
    assert_eq!(page.resources[0].published, 42);
    println!("INTAKE A4 protected skipped; message 7 edit=50 date=42; message 6 unedited");
}

#[test]
fn review_and_scan_share_version_but_reject_stale_edits() {
    let (_dir, db, t, g) = empty_catalog();
    let t = scan(&db, t, video(1, 50));
    let t = review(&db, t, g, video(1, 51));
    let row = card(&db, t);
    assert_eq!(row["caption"], "caption 51");
    assert_eq!(row["edit_date"], 51);
    let mut more = video(1, 51);
    more["media"]["variants"] = json!([
        {"media_id":"document:1","size":3,"width":1280,"height":720},
        {"media_id":"document:2","size":3,"width":1080,"height":1920},
        {"media_id":"document:2","size":3,"width":1080,"height":1920},
        {"media_id":"document:9","size":3,"mime":"image/jpeg"}
    ]);
    let t = scan(&db, t, more);
    let t = review(&db, t, g, video(2, 52));
    let t = scan(&db, t, video(3, 51));
    let t = review(&db, t, g, video(4, 50));
    let row = card(&db, t);
    assert_eq!(row["catalog"]["versions"], 1);
    assert_eq!(row["catalog"]["version"], "document:1");
    assert_eq!(row["media_id"], "document:2");
    assert_eq!(row["edit_date"], 52);
    assert_eq!(row["caption"], "caption 52");
    assert_eq!(
        db.catalog_variants(
            t,
            Key {
                message: 7,
                item: 0
            }
        )
        .unwrap()
        .len(),
        2
    );
    assert!(db.replacement_events(t, 0).unwrap().is_empty());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("INTAKE A1 A4 card=1 version=1 sources=2 primary=2 edit=52 stale=2 events=0 tasks=0");
}

#[test]
fn malformed_metadata_does_not_alias_a_source_or_poison_the_edit_clock() {
    let (_dir, _db, t, _) = empty_catalog();
    let rejected =
        |m: Value| scanned_page(t, json!({"items":[m],"next_cursor":null}), None).is_err();
    for alias in ["document:01", "document:+1", "document:-1", "photo:01"] {
        let mut m = video(1, 50);
        m["media"]["id"] = json!(alias);
        assert!(rejected(m), "{alias}");
    }
    for alt in ["document:01", "document:0", "photo:2", "../2"] {
        let mut m = video(1, 50);
        m["media"]["variants"] = json!([{"media_id":alt,"size":3}]);
        assert!(rejected(m), "{alt}");
    }
    for edit in [json!("51"), json!(-1), json!(1_800_000_000_000_i64)] {
        let mut m = video(1, 50);
        m["edit_date"] = edit;
        assert!(rejected(m));
    }
    println!("INTAKE A4 rejected 4 aliases, 4 invalid variants and 3 invalid edit clocks");
}

#[test]
fn late_receipt_binds_to_the_original_version_and_selected_source() {
    let (dir, db, t, g) = empty_catalog();
    let mut first = video(1, 50);
    first["media"]["variants"] =
        json!([{"media_id":"document:2","size":3,"width":1080,"height":1920}]);
    let t = scan(&db, t, first);
    let t = review(&db, t, g, video(2, 51));
    let root = dir.path().to_str().unwrap().to_owned();
    let claim = |row: Value| {
        assert_eq!(db.enqueue(1, root.clone(), vec![row]).unwrap(), 1);
        db.claim_next(1, root.clone()).unwrap().unwrap()
    };
    let old = claim(card(&db, t));
    let id = old.id;
    let old_path = dir.path().join(old.row["path"].as_str().unwrap());
    fs::create_dir_all(old_path.parent().unwrap()).unwrap();
    fs::write(&old_path, b"abc").unwrap();
    let digest = |bytes: &[u8]| {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    let hash = digest(b"abc");
    let t = scan(&db, t, video(3, 52));
    let t = scan(&db, t, video(3, 52));
    assert!(db.complete_job(old, json!({"file":old_path.canonicalize().unwrap(),"sha256":hash,"bytes":3,"reused":0,"ms":1})).unwrap());
    let row = card(&db, t);
    assert_eq!(row["catalog"]["versions"], 2);
    assert_eq!(row["catalog"]["local"], "none");
    assert_eq!(row["catalog"]["history"][1]["qualities"][0]["localId"], id);
    assert_eq!(db.replacement_events(t, 0).unwrap().len(), 1);
    let key = |version: &str, source: &str| FileKey {
        key: Key {
            message: 7,
            item: 0,
        },
        version: version.into(),
        source: source.into(),
    };
    assert_eq!(
        db.catalog_local_id(t, key("document:1", "document:2"))
            .unwrap(),
        Some(id)
    );
    for version in ["document:2", "document:3"] {
        assert_eq!(
            db.catalog_local_id(t, key(version, "document:2")).unwrap(),
            None
        );
    }
    let new = claim(row);
    let new_path = dir.path().join(new.row["path"].as_str().unwrap());
    assert_ne!(new_path, old_path);
    fs::create_dir_all(new_path.parent().unwrap()).unwrap();
    fs::write(new_path, b"def").unwrap();
    let after = digest(&fs::read(&old_path).unwrap());
    assert_eq!(after, hash);
    println!(
        "INTAKE A2 card=1 versions=2 events=1 old=1/2 new=3/3 distinct_paths=true old_before={hash} old_after={after}"
    );
}
