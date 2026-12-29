use super::*;
use std::io::Cursor;
fn movie() -> Vec<u8> {
    let mut b = b"\0\0\0\x0cmdatdata\0\0\0\x24moov\0\0\0\x1cmvhd".to_vec();
    b.extend([0; 12]);
    b.extend(1000u32.to_be_bytes());
    b.extend(12501u32.to_be_bytes());
    b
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
