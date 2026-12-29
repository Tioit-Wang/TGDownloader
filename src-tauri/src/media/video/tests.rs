use super::*;
#[cfg(all(windows, feature = "custom-protocol"))]
mod webview;
fn request(path: &str, origin: &str) -> Request<Vec<u8>> {
    Request::builder()
        .uri(path)
        .header("origin", origin)
        .body(vec![])
        .unwrap()
}
#[test]
fn desktop_only_numeric_ids_and_ranges() {
    let r = request("/42", ORIGIN);
    assert_eq!(access(&r, true), Some((42, ORIGIN)));
    assert!(access(&r, false).is_none());
    assert!(access(&request("/42", "http://127.0.0.1"), true).is_none());
    for invalid in [
        "null",
        "tauri://localhost.example",
        "http://tauri.localhost.example",
    ] {
        assert!(access(&request("/42", invalid), true).is_none());
    }
    for path in ["/0", "/-1", "/12?file=x", "/folder/a.mp4", "/01"] {
        assert!(access(&request(path, ORIGIN), true).is_none())
    }
    assert_eq!(segment("bytes=0-", LIMIT + 8), Some((0, LIMIT - 1)));
    assert_eq!(segment("bytes=-2", 10), Some((8, 9)));
    assert_eq!(segment("bytes=2-100", 10), Some((2, 9)));
    for v in [
        "bytes=-0",
        "bytes=1-0",
        "bytes=10-",
        "bytes=0-2,4-6",
        "bytes=-",
        "bytes=+2-",
        "bytes=18446744073709551616-",
    ] {
        assert_eq!(segment(v, 10), None)
    }
}
#[test]
fn bounded_read_rechecks_receipt_and_scope() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_string_lossy().into_owned();
    let store = Store::open(&dir.path().join("db")).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    let file = dir.path().join("clip.webm");
    let mut data = vec![7; LIMIT as usize];
    data.extend(b"tail");
    std::fs::write(&file, &data).unwrap();
    let item = json!({"peer":"-7","message_id":1,"media_id":"video:4","size":data.len(),"path":"clip.webm"});
    store.enqueue(1, root.clone(), vec![item]).unwrap();
    let job = store.claim_next(1, root.clone()).unwrap().unwrap();
    let id = job.id;
    let mut req = request("/1", ORIGIN);
    req.headers_mut()
        .insert("range", "bytes=0-".parse().unwrap());
    let get = |r: &Request<Vec<u8>>| stream(&store, 1, root.clone(), id, ORIGIN, r);
    assert!(get(&req).is_none());
    assert!(store.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":data.len(),"sha256":"a".repeat(64),"reused":0,"ms":1})).unwrap());
    assert!(stream(&store, 2, root.clone(), id, ORIGIN, &req).is_none());
    assert!(stream(&store, 1, "other".into(), id, ORIGIN, &req).is_none());
    let first = get(&req).unwrap();
    assert_eq!(first.status(), 206);
    assert_eq!(first.body().len(), LIMIT as usize);
    assert_eq!(first.headers()["content-type"], "video/webm");
    req.headers_mut()
        .insert("range", "bytes=-4".parse().unwrap());
    let last = get(&req).unwrap();
    assert_eq!(last.body(), b"tail");
    assert_eq!(
        last.headers()["content-range"],
        "bytes 2097152-2097155/2097156"
    );
    req.headers_mut()
        .insert("range", "bytes=9999999-".parse().unwrap());
    assert_eq!(get(&req).unwrap().status(), 416);
    *req.method_mut() = Method::HEAD;
    assert!(get(&req).unwrap().body().is_empty());
    std::fs::remove_file(file).unwrap();
    assert!(get(&req).is_none());
}
