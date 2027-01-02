use super::*;
use std::time::Instant;
mod parallel;
mod removed_search;
#[test]
fn index_100k_cursor_search_and_wal_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("db");
    let store = Store::open(&path).unwrap();
    store.register(42, "a".repeat(64)).unwrap();
    let start = Instant::now();
    store.call(|c|{let tx=c.transaction()?;
 tx.execute_batch("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<100000)
 INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative) SELECT 42,-7-i%2,i,'photo:'||i,i,'completed','root','group/pic_'||i||'.jpg' FROM ids;
 INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms,finished) SELECT account,CAST(peer AS TEXT),message,media,relative,bytes,printf('%064d',message),0,1,1700000000+message FROM tasks;")?;
 tx.commit()?;Ok(())}).unwrap();
    println!("100000 simulated tasks and receipts: {:?}", start.elapsed());
    let conn = reader(&path).unwrap();
    let timer = Instant::now();
    assert_eq!(
        groups(&conn, 42, "root").unwrap(),
        json!([{"peer":"-8","count":50000},{"peer":"-7","count":50000}])
    );
    assert_eq!(groups(&conn, 42, "other").unwrap(), json!([]));
    assert_eq!(groups(&conn, 43, "root").unwrap(), json!([]));
    let report = stats::aggregate(&conn, 42, "root").unwrap();
    assert_eq!(
        report["total"],
        json!({"ok":100000,"failed":0,"percent":100.0,"bytes":5000050000_u64,"saved":0})
    );
    assert_eq!(report["source"][0]["counts"]["ok"], 50000);
    assert_eq!(report["recent"][0]["name"], "pic_100000.jpg");
    println!(
        "100000 receipts reconciled: 5000050000 bytes in {:?}",
        timer.elapsed()
    );
    let mut f = json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false});
    let start = Instant::now();
    let mut count = 0;
    let mut pages = 0;
    loop {
        let result = page(&conn, 42, "root", &f).unwrap();
        pages += 1;
        let rows = result["rows"].as_array().unwrap();
        assert!(rows.len() <= 60);
        for r in rows {
            assert_eq!(r["id"], 100000 - count);
            count += 1;
        }
        if result["more"] == false {
            break;
        }
        f["before"] = rows.last().unwrap()["id"].clone();
    }
    assert_eq!(count, 100000);
    assert_eq!(pages, 1667);
    println!(
        "{pages} pages in {:?}, no missing or duplicate IDs",
        start.elapsed()
    );
    f["before"] = json!(0);
    f["query"] = json!("PIC_1234.jpg");
    f["peer"] = json!("-7");
    f["format"] = json!("jpg");
    f["min"] = json!(1234);
    f["max"] = json!(1234);
    f["from"] = json!(1700001234);
    f["to"] = json!(1700001234);
    conn.execute_batch("BEGIN").unwrap();
    let found = page(&conn, 42, "root", &f).unwrap();
    assert_eq!(found["rows"][0]["id"], 1234);
    assert!(favorite(&store, 42, "other".into(), 1234, true).is_err());
    favorite(&store, 42, "root".into(), 1234, true).unwrap();
    f["favorites"] = json!(true);
    assert_eq!(page(&conn, 42, "root", &f).unwrap()["rows"], json!([]));
    conn.execute_batch("COMMIT").unwrap();
    assert_eq!(
        page(&conn, 42, "root", &f).unwrap()["rows"][0]["favorite"],
        true
    );
    assert_eq!(page(&conn, 41, "root", &f).unwrap()["rows"], json!([]));
    assert_eq!(page(&conn, 42, "other", &f).unwrap()["rows"], json!([]));
    println!("PASS filter bounds, owner/root isolation and WAL concurrent favorite commit");
}
#[test]
fn generated_image_cache_and_path_checks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    std::fs::create_dir(&root).unwrap();
    let file = root.join("sample.png");
    image::RgbImage::new(640, 480).save(&file).unwrap();
    let file = file.canonicalize().unwrap();
    let bytes = std::fs::read(&file).unwrap();
    let size = bytes.len() as u64;
    let digest = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let r = root.to_str().unwrap();
    let p = file.to_str().unwrap();
    assert_eq!(checked(r, p, size).unwrap(), file);
    assert!(checked(r, p, size + 1).is_err());
    let outside = tmp.path().join("outside.png");
    std::fs::write(&outside, &bytes).unwrap();
    assert!(checked(r, outside.canonicalize().unwrap().to_str().unwrap(), size).is_err());
    assert!(thumb(&file, "wrong").is_err());
    let jpeg = thumb(&file, &digest).unwrap();
    assert_eq!(thumb(&file, &digest).unwrap(), jpeg);
    let decoded = image::load_from_memory(
        &STANDARD
            .decode(jpeg.strip_prefix("data:image/jpeg;base64,").unwrap())
            .unwrap(),
    )
    .unwrap();
    assert_eq!((decoded.width(), decoded.height()), (240, 180));
    let large = render_thumb(&file, &digest, true).unwrap();
    let decoded =
        image::load_from_memory(&STANDARD.decode(large.split_once(',').unwrap().1).unwrap())
            .unwrap();
    assert_eq!((decoded.width(), decoded.height()), (640, 480));
    assert_eq!(thumb(&file, &digest).unwrap(), jpeg);
    std::fs::remove_file(&file).unwrap();
    assert!(checked(r, p, size).is_err());
}

#[test]
fn queue_receipt_binding_survives_reopen_and_conflicting_history() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    let path = tmp.path().join("tasks.db");
    let file = tmp.path().join("sample.png");
    image::RgbImage::new(32, 24).save(&file).unwrap();
    let file = file.canonicalize().unwrap();
    let bytes = std::fs::read(&file).unwrap();
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    for peer in [-7, -8] {
        let row = json!({"peer":peer.to_string(),"message_id":1,"media_id":"photo:1","size":bytes.len(),"path":"sample.png"});
        assert_eq!(
            db.enqueue_legacy_fixture(1, root.clone(), vec![row])
                .unwrap(),
            1
        );
        let job = db.claim_next(1, root.clone()).unwrap().unwrap();
        let id = job.id;
        let mut receipt =
            json!({"file":file,"bytes":bytes.len(),"sha256":digest,"reused":0,"ms":1});
        if peer == -8 {
            let claim = job.clone();
            let hit = db
                .call(move |c| {
                    Ok(crate::storage::sharing::candidates(c, &claim)?
                        .pop()
                        .unwrap())
                })
                .unwrap();
            assert_eq!(hit.digest, digest);
            receipt["sharing_generation"] = json!(hit.generation);
            receipt["reused"] = json!(bytes.len());
        }
        assert!(db.complete_job(job, receipt).unwrap());
        favorite(&db, 1, root.clone(), id, true).unwrap();
    }
    db.call(|c|{c.execute_batch("INSERT INTO receipts SELECT account,peer,message,media,'wrong.png',bytes,digest,reused,elapsed_ms,4000000000 FROM receipts;")?; Ok(())}).unwrap();
    drop(db);
    let db = Store::open(&path).unwrap();
    let queue = db.queue_rows(1, root.clone()).unwrap();
    assert_eq!(queue.len(), 2);
    for r in queue {
        let p = checked(&root, r["path"].as_str().unwrap(), bytes.len() as u64).unwrap();
        assert_eq!(p, file);
        assert!(thumb(&p, &digest).is_ok());
    }
    let f = json!({"before":0,"query":"sample","peer":"","format":"png","min":0,"max":0,"from":0,"to":3999999999_i64,"favorites":true});
    let result = page(&reader(&path).unwrap(), 1, &root, &f).unwrap();
    assert_eq!(result["rows"].as_array().unwrap().len(), 2);
    assert_eq!(result["rows"][0]["peer"], "-8");
    assert_eq!(result["rows"][1]["peer"], "-7");
}

#[test]
fn categories_and_sorted_cursors() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("db");
    let store = Store::open(&path).unwrap();
    store.register(42, "a".repeat(64)).unwrap();
    store.call(|db| {
        db.execute_batch("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<125)
            INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative)
            SELECT 42,-7,i,'doc:'||i,10+i%3,'completed','root','dir/'||i||
                CASE i%5 WHEN 0 THEN '.JpG' WHEN 1 THEN '.mp4' WHEN 2 THEN '.GIF' WHEN 3 THEN '.opus' ELSE '.jpg.zip' END FROM ids;
            INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms,finished)
            SELECT account,CAST(peer AS TEXT),message,media,relative,bytes,printf('%064d',message),0,1,100+message%2 FROM tasks;")?;
        Ok(())
    }).unwrap();
    let conn = reader(&path).unwrap();
    let mut f = json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false});
    let fetch = |f: &Value| page(&conn, 42, "root", f);
    let mut stars = f.clone();
    stars["favorites"] = json!(true);
    stars["workspaceScope"] = json!("[\"42\",\"root\"]");
    stars["favoriteKeys"] = Value::Array(
        (1..=61)
            .map(|n| json!(["-7", n, format!("doc:{n}")]))
            .collect(),
    );
    favorite(&store, 42, "root".into(), 125, true).unwrap();
    let first = fetch(&stars).unwrap();
    assert_eq!(first["rows"][0]["media_id"], "doc:61");
    assert_eq!(first["rows"][0]["favorite"], true);
    assert_eq!(first["more"], true);
    stars["before"] = first["rows"][59]["id"].clone();
    let last = fetch(&stars).unwrap();
    assert_eq!(last["rows"][0]["id"], 1);
    assert_eq!(last["more"], false);
    stars["before"] = json!(0);
    for keys in [
        json!([]),
        json!([["-8", 1, "doc:1"], ["-7", 1, "doc:2"], ["-7", 2, "doc:1"]]),
    ] {
        stars["favoriteKeys"] = keys;
        assert_eq!(fetch(&stars).unwrap()["rows"], json!([]));
    }
    assert!(page(&conn, 43, "root", &stars).is_err());
    assert!(page(&conn, 42, "other", &stars).is_err());
    stars["favoriteKeys"] = json!([["-7", 1]]);
    assert!(fetch(&stars).is_err());
    stars.as_object_mut().unwrap().remove("favoriteKeys");
    assert_eq!(fetch(&stars).unwrap()["rows"][0]["id"], 125);
    for (n, kind) in ["image", "video", "gif", "audio", "file"]
        .iter()
        .enumerate()
    {
        f["category"] = json!(kind);
        let result = fetch(&f).unwrap();
        let rows = result["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 25);
        assert!(
            rows.iter()
                .all(|r| r["id"].as_u64().unwrap() % 5 == n as u64)
        );
    }
    f["category"] = json!("invalid");
    assert!(fetch(&f).is_err());
    f["category"] = json!("all");
    for (sort, field, descending) in [
        ("newest", "finished", true),
        ("oldest", "finished", false),
        ("largest", "bytes", true),
        ("smallest", "bytes", false),
    ] {
        f["sort"] = json!(sort);
        f["before"] = json!(0);
        let mut expected: Vec<_> = (1..=125).collect();
        expected.sort_by_key(|&id| (id % if field == "bytes" { 3 } else { 2 }, id));
        if descending {
            expected.reverse();
        }
        for chunk in expected.chunks(60) {
            let result = fetch(&f).unwrap();
            let rows = result["rows"].as_array().unwrap();
            assert_eq!(
                rows.iter()
                    .map(|r| r["id"].as_i64().unwrap())
                    .collect::<Vec<_>>(),
                chunk
            );
            assert_eq!(result["more"], chunk.len() == 60);
            let last = rows.last().unwrap();
            f["before"] = last["id"].clone();
            f["cursorValue"] = last[field].clone();
        }
    }
    f["cursorValue"] = Value::Null;
    assert!(fetch(&f).is_err());
    f["sort"] = json!("invalid");
    assert!(fetch(&f).is_err());
}

#[test]
fn video_cover_requires_a_live_scoped_receipt() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let file = root.join("test.webm");
    let db_path = root.join("db");
    std::fs::write(&file, b"A").unwrap();
    let store = Store::open(&db_path).unwrap();
    store.register(42, "a".repeat(64)).unwrap();
    let dir = root.to_str().unwrap().to_owned();
    let path = file.to_str().unwrap().to_owned();
    store.call(move |db| {
        db.execute("INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative) VALUES (42,-7,1,'doc:1',1,'completed',?,'test.webm')", [&dir])?;
        db.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) VALUES (42,'-7',1,'doc:1',?,1,?,0,1)", params![path,"a".repeat(64)])?;
        Ok(())
    }).unwrap();
    let conn = reader(&db_path).unwrap();
    let f = json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false,"coverId":1});
    let get = |user, dir: &str| page(&conn, user, dir, &f).unwrap()["rows"][0]["coverKey"].clone();
    let dir = root.to_str().unwrap();
    let key = get(42, dir);
    assert_eq!(key.as_str().unwrap().len(), 64);
    assert_eq!(key, get(42, dir));
    assert!(get(43, dir).is_null());
    assert!(get(42, "other").is_null());
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
    assert_ne!(key, get(42, dir));
    std::fs::write(&file, b"AB").unwrap();
    assert!(get(42, dir).is_null());
    std::fs::remove_file(&file).unwrap();
    assert!(get(42, dir).is_null());
}
