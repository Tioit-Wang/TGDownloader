use super::*;
use crate::media::video::LocalPlayback;
use tauri::http::Request;

fn indexed(db: &Store) -> i64 {
    db.call(|c| Ok(c.query_row("SELECT count(*) FROM video_features", [], |r| r.get(0))?))
        .unwrap()
}

#[test]
fn save_before_first_lookup() {
    roundtrip(false);
}

#[test]
fn save_after_indexing_original() {
    roundtrip(true);
}

fn roundtrip(warm: bool) {
    let data: Vec<_> = (0..LEN).map(|i| (i % 251) as u8).collect();
    let (tmp, db, root, task) = fixture_with_data(data.clone());
    let source = Path::new(&root).join("clip.mp4").canonicalize().unwrap();
    let identity = files::stamp(&File::open(&source).unwrap()).unwrap();
    let finished: i64 = db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT json_extract(receipt_copy,'$[4]') FROM catalog_completed WHERE local_id=?",
                [task],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    let row = json!({"id":task,"peer":"-1","message":1,"media_id":"video:77","bytes":LEN,"finished":finished});
    if warm {
        let before = db
            .duplicate_page(1, &root, &row, &LocalPlayback::default())
            .unwrap();
        assert_eq!(before["target"]["status"], "ready");
        assert_eq!(before["exact"], json!([]));
    }
    assert_eq!(indexed(&db), i64::from(warm));
    save(&db, 1, &root, task, || Ok(())).unwrap();
    drop(db);

    let db = Store::open(&tmp.path().join("index.db")).unwrap();
    assert_eq!(counts(&db), (1, 1, 2, 1));
    let dest: String = db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT m.path FROM media_copies m
                 JOIN sharing_entities e USING(account,path,bytes,digest)
                 JOIN catalog_completed v ON v.local_id=m.task_id AND v.account=m.account
                   AND v.task_root=m.root AND v.path=m.source_path AND v.peer=m.peer
                   AND v.message=m.message AND v.media=m.media AND v.digest=m.digest
                   AND v.bytes=m.bytes AND v.receipt_copy=m.receipt_copy
                 WHERE m.account=1 AND m.task_id=?",
                [task],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    let copy = checked(&root, &dest, LEN as u64).unwrap();
    assert_ne!(files::stamp(&File::open(&copy).unwrap()).unwrap(), identity);
    assert_eq!(fs::read(&copy).unwrap(), data);
    let playback = LocalPlayback::default();
    db.query_bytes_for_test();
    let page = db.duplicate_page(1, &root, &row, &playback).unwrap();
    let first = db.query_bytes_for_test();
    assert_eq!(first, if warm { LEN } else { 2 * LEN });
    assert_eq!(page["target"]["row"]["name"], "clip.mp4");
    assert_eq!(page["exact"].as_array().unwrap().len(), 1);
    assert_eq!(page["exact"][0]["status"], "ready");
    let saved = &page["exact"][0]["row"];
    assert_eq!(saved["copy"], true);
    assert_eq!(saved["name"], copy.file_name().unwrap().to_str().unwrap());
    assert_ne!(saved["name"], "clip.mp4");
    for field in ["peer", "message", "media_id", "bytes"] {
        assert_eq!(saved[field], row[field]);
    }
    let id = saved["id"].as_i64().unwrap();
    assert!((3 << 50..1 << 52).contains(&id));
    assert_eq!(indexed(&db), 2);
    let hot = db.duplicate_page(1, &root, &row, &playback).unwrap();
    assert_eq!(hot["exact"][0]["row"]["name"], saved["name"]);
    assert_eq!(db.query_bytes_for_test(), 0);

    let origin = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    let request = Request::builder()
        .uri(format!("/{id}"))
        .header("origin", origin)
        .header("range", "bytes=262142-262147")
        .body(vec![])
        .unwrap();
    let denied = |user, dir: &str| {
        assert!(
            playback
                .read(&db, user, dir, id, origin, &request)
                .is_none()
        );
        assert!(
            playback
                .copy_folder(&db, user, dir, id, |_| panic!("unexpected folder"))
                .is_err()
        );
    };
    for (user, dir) in [(2, root.as_str()), (1, tmp.path().to_str().unwrap())] {
        assert!(db.duplicate_page(user, dir, &row, &playback).is_err());
        denied(user, dir);
    }
    let moved = tmp.path().join("moved.mp4");
    fs::rename(&source, &moved).unwrap();
    let reply = playback.read(&db, 1, &root, id, origin, &request).unwrap();
    assert_eq!(reply.status(), 206);
    assert_eq!(
        reply.headers()["content-range"],
        "bytes 262142-262147/300001"
    );
    assert_eq!(reply.body().as_slice(), &data[262142..=262147]);
    let mut shown = false;
    playback
        .copy_folder(&db, 1, &root, id, |dir| {
            assert_eq!(Some(dir), copy.parent());
            shown = true;
            Ok(())
        })
        .unwrap();
    assert!(shown);
    fs::rename(&moved, &source).unwrap();
    fs::write(&copy, vec![0; LEN]).unwrap();
    denied(1, &root);
    let changed = db.duplicate_page(1, &root, &row, &playback).unwrap();
    assert_eq!(changed["exact"], json!([]));
    assert_eq!(changed["unavailable"][0]["status"], "changed");
    assert_eq!(fs::read(source).unwrap(), data);
    println!(
        "ROUNDTRIP warm={warm} first={first} hot=0 source=1 entities=2 real_name=true moved=206 folder=parent account/root/tamper=denied"
    );
}

#[test]
fn failed_recheck_preserves_original_across_reopen() {
    let (tmp, db, root, task) = fixture();
    let source = Path::new(&root).join("clip.mp4");
    let identity = files::stamp(&File::open(&source).unwrap()).unwrap();
    let mut reached = false;
    assert_eq!(
        save(&db, 1, &root, task, || {
            reached = true;
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
            Err(STALE)
        }),
        Err(STALE)
    );
    assert!(reached);
    drop(db);
    let db = Store::open(&tmp.path().join("index.db")).unwrap();
    assert_eq!(counts(&db), (1, 1, 1, 0));
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    assert_eq!(
        files::stamp(&File::open(&source).unwrap()).unwrap(),
        identity
    );
    assert_eq!(fs::read(source).unwrap(), vec![7u8; LEN]);
    println!("ROUNDTRIP failed recheck: pending=1 -> 0 original identity+bytes preserved");
}
