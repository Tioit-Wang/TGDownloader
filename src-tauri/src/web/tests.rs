use super::*;
use reqwest::Client;
use tokio::time::timeout;

async fn setup() -> (tempfile::TempDir, Client, Server, String) {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(Store::open(&dir.path().join("db")).unwrap());
    db.register(42, "a".repeat(64)).unwrap();
    for (id, root) in [(1, "root"), (2, "other")] {
        db.enqueue(42,root.into(),vec![json!({"peer":"-7","message_id":id,"media_id":"photo:1","size":3,"path":"-7/private.jpg"})]).unwrap();
    }
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let (server, code) = Server::start(db, 42, "root".into(), 0, None).await.unwrap();
    (dir, client, server, code)
}
#[tokio::test]
#[ignore = "requires npm run build, Node 22 and Chrome or Edge"]
async fn browser_axum() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let (dir, _client, server, code) = library_with_extra(60).await;
    let profile = dir.path().join("browser");
    let url = server.url.clone();
    let status = tokio::task::spawn_blocking(move || {
        let mut child = Command::new("node")
            .arg("../scripts/check-web.mjs")
            .arg(url)
            .arg(profile)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(code.as_bytes())
            .unwrap();
        child.wait().unwrap()
    })
    .await
    .unwrap();
    server.stop().await;
    assert!(status.success());
}
async fn login(c: &Client, url: &str, code: String) -> String {
    let r = c
        .post(format!("{url}/api/pair"))
        .header(header::ORIGIN, url)
        .body(code)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), Code::OK);
    let result: Value = serde_json::from_str(&r.text().await.unwrap()).unwrap();
    result["token"].as_str().unwrap().into()
}
#[tokio::test]
async fn pairing_deadline_rejects_unused_code() {
    let (_dir, c, s, code) = setup().await;
    s.site.auth.lock().await.expires = Instant::now();
    let response = c
        .post(format!("{}/api/pair", s.url))
        .header(header::ORIGIN, &s.url)
        .body(code)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), Code::UNAUTHORIZED);
    assert!(s.site.auth.lock().await.token.is_none());
    s.stop().await;
}
#[tokio::test]
async fn origin_expiry_rate_limit_and_asset_boundary() {
    let (_dir, c, s, code) = setup().await;
    let url = &s.url;
    assert!(url.starts_with("http://127.0.0.1:"));
    for path in ["speed", "groups", "media", "thumbnail/1", "file/1"] {
        assert_eq!(
            c.get(format!("{url}/api/{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            Code::UNAUTHORIZED
        );
    }
    for path in ["/tasks.db", "/media/private.jpg", "/assets/private.jpg"] {
        assert_eq!(
            c.get(format!("{url}{path}")).send().await.unwrap().status(),
            Code::NOT_FOUND
        );
    }
    let pair = || c.post(format!("{url}/api/pair"));
    assert_eq!(pair().send().await.unwrap().status(), Code::FORBIDDEN);
    assert_eq!(
        pair()
            .header(header::ORIGIN, "https://example.invalid")
            .send()
            .await
            .unwrap()
            .status(),
        Code::FORBIDDEN
    );
    assert_eq!(
        c.get(url)
            .header(header::HOST, "example.invalid")
            .send()
            .await
            .unwrap()
            .status(),
        Code::FORBIDDEN
    );
    {
        for _ in 0..5 {
            let response = pair()
                .header(header::ORIGIN, url)
                .body("")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), Code::UNAUTHORIZED);
        }
    }
    assert_eq!(
        pair()
            .header(header::ORIGIN, url)
            .body(code.clone())
            .send()
            .await
            .unwrap()
            .status(),
        Code::TOO_MANY_REQUESTS
    );
    s.site.auth.lock().await.reset = Instant::now();
    let token = login(&c, url, code.clone()).await;
    assert_eq!(
        pair()
            .header(header::ORIGIN, url)
            .body(code)
            .send()
            .await
            .unwrap()
            .status(),
        Code::UNAUTHORIZED
    );
    s.site.auth.lock().await.expires = Instant::now();
    for path in ["speed", "media", "file/1"] {
        assert_eq!(
            c.get(format!("{url}/api/{path}"))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap()
                .status(),
            Code::UNAUTHORIZED
        );
    }
    s.stop().await;
}
#[tokio::test]
async fn read_only_shutdown_rebind() {
    let (_dir, c, s, code) = setup().await;
    let url = s.url.clone();
    let db = s.site.db.clone();
    let port = url.rsplit(':').next().unwrap().parse::<u16>().unwrap();
    assert!(
        Server::start(db.clone(), 42, "root".into(), port, None)
            .await
            .is_err()
    );
    let token = login(&c, &url, code).await;
    let r = c
        .get(format!("{url}/api/media"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
    let list: Value = serde_json::from_str(&r.text().await.unwrap()).unwrap();
    assert_eq!(list, json!([]));
    for op in ["pause", "resume", "cancel", "raise", "retry"] {
        let response = c
            .post(format!("{url}/api/{op}/1"))
            .header(header::ORIGIN, &url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert!(matches!(
            response.status(),
            Code::NOT_FOUND | Code::METHOD_NOT_ALLOWED
        ));
        // Drain the body before shutting down the listener, even for 404/405.
        response.bytes().await.unwrap();
    }
    drop(c);
    let active = db.claim_next(42, "root".into()).unwrap().unwrap();
    s.stop().await;
    let _rebound = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
        .await
        .unwrap();
    assert!(db.active(&active).unwrap());
    let msg = json!({"update_id":1,"message":{"from":{"id":42,"is_bot":false},"chat":{"type":"private","id":42},"text":"/status"}});
    assert_eq!(
        db.bot_update(42, 55, "root".into(), msg)
            .unwrap()
            .as_deref(),
        Some("downloading 1")
    );
}

#[tokio::test]
async fn shutdown_during_batch() {
    use tokio::io::AsyncWriteExt;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    let data = tmp.path().join("app");
    std::fs::create_dir_all(root.join("-10")).unwrap();
    std::fs::create_dir(&data).unwrap();
    let db = Arc::new(Store::open(&data.join("db")).unwrap());
    db.register(1, "a".repeat(64)).unwrap();
    db.quota(1, Some([100, 100, 0, 0])).unwrap();
    let dir = root.to_str().unwrap().to_owned();
    let rows=(1..=2).map(|id|{
        let path=format!("-10/{id}_photo_{id}.jpg");
        json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":path})
    }).collect();
    db.enqueue(1, dir.clone(), rows).unwrap();
    for row in db.queue_rows(1, dir.clone()).unwrap() {
        std::fs::write(
            root.join(row["path"].as_str().unwrap()),
            row["message"].to_string().repeat(3),
        )
        .unwrap();
    }
    let (server, code) = Server::start(db.clone(), 1, dir.clone(), 0, None)
        .await
        .unwrap();
    let addr = server.url.strip_prefix("http://").unwrap().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap();
    let token = login(&client, &server.url, code).await;
    let gate = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let mode = format!("batchGate:{}", gate.local_addr().unwrap().port());
    let worker_db = db.clone();
    let run = tokio::task::spawn_blocking(move || {
        crate::links::download::test_pair(&worker_db, &root, &data, &mode)
    });
    let (mut release, _) = timeout(Duration::from_secs(10), gate.accept())
        .await
        .unwrap()
        .unwrap();
    let media = client
        .get(format!("{}/api/media", server.url))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(media.text().await.unwrap(), "[]");
    server.stop().await;
    let _bound = TcpListener::bind(addr).await.unwrap();
    let check = |update: i64, state: &str| {
        let rows = db.queue_rows(1, dir.clone()).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r["state"] == state));
        let msg = json!({"update_id":update,"message":{"from":{"id":1,"is_bot":false},"chat":{"type":"private","id":1},"text":"/status"}});
        assert_eq!(
            db.bot_update(1, 55, dir.clone(), msg).unwrap(),
            Some(format!("{state} 2"))
        );
    };
    check(1, "downloading");
    assert_eq!(db.quota(1, None).unwrap()["confirmed"], 0);
    release.write_all(b"1").await.unwrap();
    run.await.unwrap();
    check(2, "completed");
    assert_eq!(db.quota(1, None).unwrap()["confirmed"], 6);
    let receipts: i64 = db
        .call(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM receipts WHERE account=1 AND bytes=3",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(receipts, 2);
    println!(
        "PASS Web stopped, port rebound; queue and Bot /status downloading 2 -> completed 2; mock IPC 2 receipts, 6 confirmed bytes"
    );
}

async fn library_setup() -> (tempfile::TempDir, Client, Server, String) {
    library_with_extra(0).await
}
async fn library_with_extra(extra: i32) -> (tempfile::TempDir, Client, Server, String) {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let db = Arc::new(Store::open(&root.join("db")).unwrap());
    db.register(42, "a".repeat(64)).unwrap();
    remember_groups(
        42,
        &[
            json!({"id":"-7","title":"相册"}),
            json!({"id":"-8","title":"视频组"}),
        ],
    );
    let base = [
        (1, -7, "photo.png"),
        (2, -8, "clip.mp4"),
        (3, -9, "other.png"),
    ];
    let seeded = base
        .into_iter()
        .map(|(id, peer, name)| (id, peer, name.to_owned()));
    let more = (4..4 + extra).map(|id| (id, -7 - id % 2, format!("photo-{id}.png")));
    for (id, peer, name) in seeded.chain(more) {
        let file = root.join(&name);
        if id == 2 {
            std::fs::write(&file, b"abcdef").unwrap()
        } else {
            image::RgbImage::new(8, 8).save(&file).unwrap()
        }
        let bytes = std::fs::read(&file).unwrap();
        let size = bytes.len() as i64;
        let hash = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let folder = if id == 3 {
            let other = dir.path().join("other");
            std::fs::create_dir_all(&other).unwrap();
            other.canonicalize().unwrap().to_str().unwrap().to_owned()
        } else {
            root.to_str().unwrap().to_owned()
        };
        db.enqueue(42,folder.clone(),vec![json!({"peer":peer.to_string(),"message_id":id,"media_id":"test","size":size,"path":format!("{peer}/{name}")})]).unwrap();
        let job = db.claim_next(42, folder.clone()).unwrap().unwrap();
        let output = std::path::Path::new(&folder).join(job.row["path"].as_str().unwrap());
        std::fs::create_dir_all(output.parent().unwrap()).unwrap();
        std::fs::rename(file, &output).unwrap();
        assert!(db.complete_job(job,json!({"file":output.canonicalize().unwrap(),"bytes":size,"sha256":hash,"reused":0,"ms":1})).unwrap());
    }
    let (server, code) = Server::start(db, 42, root.to_str().unwrap().into(), 0, None)
        .await
        .unwrap();
    (
        dir,
        Client::builder().no_proxy().build().unwrap(),
        server,
        code,
    )
}

#[tokio::test]
async fn library_filter_preview_and_revoke() {
    let (_dir, c, s, code) = library_setup().await;
    let token = login(&c, &s.url, code).await;
    let url = |path: &str| format!("{}/api/{path}", s.url);
    let get = |path: &str| c.get(url(path)).bearer_auth(&token);
    let post = |path: &str| {
        c.post(url(path))
            .header(header::ORIGIN, &s.url)
            .bearer_auth(&token)
    };
    let read = async |path: &str| -> Value {
        serde_json::from_str(
            &get(path)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .text()
                .await
                .unwrap(),
        )
        .unwrap()
    };
    assert_eq!(
        read("groups").await,
        json!([{"name":"视频组","peer":"-8","count":1},{"name":"相册","peer":"-7","count":1}])
    );
    assert_eq!(read("media?before=0").await.as_array().unwrap().len(), 2);
    s.site.db.speed.report(42, &s.site.root, 0, 4096);
    assert_eq!(read("speed").await, json!({"bytesPerSecond":4096}));
    let images = read("media?peer=-7").await;
    assert_eq!(images, read("media?before=2").await);
    // Exact, independently pinned output identity for (42,-7,1,0,"test",slot 0).
    assert_eq!(
        images[0]["name"],
        "photo-d0230b705fdd2d8b8f7b58ef4d804119-00.png"
    );
    assert_eq!(get("file/3").send().await.unwrap().status(), 404);
    assert_eq!(
        get("thumbnail/1").send().await.unwrap().headers()[header::CONTENT_TYPE],
        "image/jpeg"
    );
    let play = post("play/2").send().await.unwrap();
    assert_eq!(play.status(), 204);
    let cookie = play.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let video = || c.get(url("file/2")).header(header::COOKIE, cookie);
    let part = video()
        .header(header::RANGE, "bytes=1-3")
        .send()
        .await
        .unwrap();
    assert_eq!(part.status(), 206);
    assert_eq!(part.text().await.unwrap(), "bcd");
    assert_eq!(
        c.get(url("file/1"))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(post("disconnect").send().await.unwrap().status(), 204);
    assert_eq!(video().send().await.unwrap().status(), 401);
    assert_eq!(get("speed").send().await.unwrap().status(), 401);
    s.stop().await;
}
