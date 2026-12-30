use super::*;
use std::io::Cursor;
fn movie() -> Vec<u8> {
    let mut b = b"\0\0\0\x0cmdatdata\0\0\0\x24moov\0\0\0\x1cmvhd".to_vec();
    b.extend([0; 12]);
    b.extend(1000u32.to_be_bytes());
    b.extend(12501u32.to_be_bytes());
    b
}
#[test]
fn fragmented_movie_duration_uses_movie_timescale() {
    for version in [0u8, 1] {
        let mut b = movie();
        b[40..44].copy_from_slice(&90000u32.to_be_bytes());
        b[44..48].fill(0);
        let n = 16 + 4 * u32::from(version);
        b[12..16].copy_from_slice(&(36 + n + 8).to_be_bytes());
        b.extend((n + 8).to_be_bytes());
        b.extend(b"mvex");
        b.extend(n.to_be_bytes());
        b.extend(b"mehd");
        b.extend([version, 0, 0, 0]);
        if version == 1 {
            b.extend([0; 4]);
        }
        b.extend(225000u32.to_be_bytes());
        assert_eq!(mp4(&mut Cursor::new(&b), b.len() as u64), Some(2500.));
        b.pop();
        assert_eq!(mp4(&mut Cursor::new(&b), b.len() as u64), None);
    }
}
fn web() -> Vec<u8> {
    let mut b = vec![
        0x18, 0x53, 0x80, 0x67, 0xff, 0x15, 0x49, 0xa9, 0x66, 0x92, 0x44, 0x89, 0x88,
    ];
    b.extend(1250.5f64.to_be_bytes());
    b.extend([0x2a, 0xd7, 0xb1, 0x83, 0x1e, 0x84, 0x80]);
    b
}
#[test]
fn container_headers_and_truncation() {
    let m = movie();
    let w = web();
    assert_eq!(mp4(&mut Cursor::new(&m), m.len() as u64), Some(12501.));
    assert_eq!(matroska(&mut Cursor::new(&w), w.len() as u64), Some(2501.));
    for i in 0..m.len() {
        assert!(mp4(&mut Cursor::new(&m[..i]), i as u64).is_none())
    }
    for i in 0..w.len() {
        assert!(matroska(&mut Cursor::new(&w[..i]), i as u64).is_none())
    }
}
#[test]
fn queue_index_and_inclusive_duration_filter() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    let path = tmp.path().join("db");
    let store = Store::open(&path).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    for (i, (name, b)) in [
        ("movie.mp4", movie()),
        ("movie.mkv", web()),
        ("movie.webm", web()),
        ("bad.mp4", vec![0; 8]),
    ]
    .into_iter()
    .enumerate()
    {
        let file = tmp.path().join(name);
        std::fs::write(&file, &b).unwrap();
        let item =
            json!({"peer":"-7","message_id":i+1,"media_id":"video:4","size":b.len(),"path":name});
        store.enqueue(1, root.clone(), vec![item]).unwrap();
        let job = store.claim_next(1, root.clone()).unwrap().unwrap();
        let hash: String = Sha256::digest(&b)
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect();
        assert!(store.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":b.len(),"sha256":hash,"reused":0,"ms":1})).unwrap());
    }
    let db = reader(&path).unwrap();
    assert_eq!(index(&store, &db, 2, &root).unwrap()["added"], 0);
    assert_eq!(index(&store, &db, 1, "other").unwrap()["added"], 0);
    assert_eq!(
        index(&store, &db, 1, &root).unwrap(),
        json!({"added":3,"unknown":1})
    );
    assert_eq!(index(&store, &db, 1, &root).unwrap()["added"], 0);
    let find = |min, max| {
        page(
            &db,
            1,
            &root,
            &json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false,"minMs":min,"maxMs":max}),
        )
    };
    assert_eq!(find(0, 0).unwrap()["rows"].as_array().unwrap().len(), 4);
    assert_eq!(
        find(2501, 2501).unwrap()["rows"].as_array().unwrap().len(),
        2
    );
    assert_eq!(find(2502, 0).unwrap()["rows"][0]["durationMs"], 12501);
    assert_eq!(find(0, 2500).unwrap()["rows"], json!([]));
    assert!(find(100, 99).is_err());
    assert!(find(-1, 0).is_err());
}

#[test]
fn library_auto_indexes_existing_and_new_videos() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    let path = tmp.path().join("db");
    let store = Store::open(&path).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    let add = |id: i64, name: &str, b: Vec<u8>| {
        let file = tmp.path().join(name);
        std::fs::write(&file, &b).unwrap();
        let item =
            json!({"peer":"-7","message_id":id,"media_id":"video:4","size":b.len(),"path":name});
        store.enqueue(1, root.clone(), vec![item]).unwrap();
        let job = store.claim_next(1, root.clone()).unwrap().unwrap();
        let hash: String = Sha256::digest(&b)
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect();
        assert!(store.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":b.len(),"sha256":hash,"reused":0,"ms":1})).unwrap());
    };
    let list = |min| {
        let f = json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false,"minMs":min});
        library_page(&store, &reader(&path).unwrap(), 1, &root, &f).unwrap()["rows"].clone()
    };
    add(1, "old.mp4", movie());
    add(2, "broken.mp4", vec![0; 8]);
    let rows = list(0);
    assert!(rows[0]["durationMs"].is_null());
    assert_eq!(rows[1]["durationMs"], 12501);
    add(3, "new.webm", web());
    assert_eq!(list(1)[0]["durationMs"], 2501);
    assert_eq!(
        reader(&path)
            .unwrap()
            .query_row(
                "SELECT count(*) FROM tasks WHERE duration_ms IN (12501,2501)",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        2
    );
}
