use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::timeout,
};

fn fixture() -> (tempfile::TempDir, Arc<Store>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    (dir, Arc::new(db))
}
#[tokio::test]
async fn bot_notices_commit_retry_and_stop() {
    use crate::storage::queue::Stop;
    let (_dir, db) = fixture();
    notices::start(&db, 42, "root".into()).unwrap();
    for (n, root) in [(6, "root"), (1, "other")] {
        let rows=(1..=n).map(|id|json!({"peer":if root=="root"{"-10"}else{"-11"},"message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":format!("-10/private_{id}.jpg")})).collect();
        db.enqueue(42, root.into(), rows).unwrap();
    }
    let claim = |root: &str| db.claim_next(42, root.into()).unwrap().unwrap();
    let receipt = || json!({"file":"private","bytes":3,"sha256":"a".repeat(64),"reused":0,"ms":2});
    assert!(db.complete_job(claim("other"), receipt()).unwrap());
    db.call(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE tasks SET state='failed' WHERE root='root'", [])?;
        tx.rollback()?;
        Ok(())
    })
    .unwrap();
    assert!(db.complete_job(claim("root"), receipt()).unwrap());
    for stop in [
        Stop::Failed("private".into()),
        Stop::Paused("日额度不足以预留下一文件".into()),
        Stop::Paused("磁盘空间不足，需额外保留 50 GB".into()),
        Stop::Skipped("无权限".into()),
    ] {
        assert!(db.stop_job(claim("root"), stop).unwrap());
    }
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bot = Bot::with_client(
        "55:test",
        reqwest::Client::builder().no_proxy().build().unwrap(),
    )
    .set_api_url(
        format!("http://{}", server.local_addr().unwrap())
            .parse()
            .unwrap(),
    );
    let message = json!({"message_id":1,"date":1712345678,"chat":{"id":42,"type":"private","first_name":"test"},"text":"ok"});
    timeout(Duration::from_secs(5), async {
        for (ok, response) in [(false, Value::Null), (true, message)] {
            let (sent, req) = tokio::join!(
                notices::flush(&bot, &db, 42),
                exchange(&server, "sendmessage", response)
            );
            assert_eq!(sent.is_ok(), ok);
            assert_eq!(req["chat_id"], 42);
            assert_eq!(
                req["text"],
                "下载完成 1 项\n下载失败 1 项\n额度暂停 1 项\n空间或目录异常暂停 1 项"
            );
        }
        notices::flush(&bot, &db, 42).await.unwrap();
    })
    .await
    .unwrap();
    let job = claim("root");
    let (tx, rx) = watch::channel(String::new());
    let worker = db.clone();
    let task = tokio::spawn(async move {
        tokio::join!(
            poll(
                bot.clone(),
                worker.clone(),
                42,
                "root".into(),
                tx,
                watch::channel("original".into()).1,
                |_, _| panic!()
            ),
            notices::deliver(bot, worker, 42)
        );
    });
    let session = Session {
        db: db.clone(),
        task,
        status: rx,
        proxy: String::new(),
        root: "root".into(),
        quality: watch::channel("original".into()).0,
    };
    let (_socket, _) = timeout(Duration::from_secs(3), server.accept())
        .await
        .unwrap()
        .unwrap();
    timeout(Duration::from_secs(2), session.stop())
        .await
        .unwrap()
        .unwrap();
    assert!(db.active(&job).unwrap());
    assert!(db.complete_job(job, receipt()).unwrap());
    assert_eq!(
        db.call(|conn| Ok(conn.query_row(
            "SELECT count(*) FROM sqlite_temp_master WHERE name IN ('bot_count','bot_totals')",
            [],
            |r| r.get::<_, i64>(0)
        )?))
        .unwrap(),
        0
    );
}
#[tokio::test]
async fn socks_hostname_retry_and_abort() {
    let (_dir, db) = fixture();
    let key = Token::parse(format!("55:{}", "a".repeat(35))).unwrap();
    assert!(client("192.0.2.1:8080", &key).is_err());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap().to_string();
    let bot = client(&proxy, &key).unwrap();
    let (tx, mut rx) = watch::channel(String::new());
    let task = tokio::spawn(poll(
        bot,
        db,
        42,
        "root".into(),
        tx,
        watch::channel("original".into()).1,
        |_, _| panic!(),
    ));
    timeout(Duration::from_secs(8), async {
        for wait in [2, 5] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut hello = [0; 3];
            socket.read_exact(&mut hello).await.unwrap();
            assert_eq!(hello, [5, 1, 0]);
            socket.write_all(&[5, 0]).await.unwrap();
            let mut connect = [0; 5];
            socket.read_exact(&mut connect).await.unwrap();
            assert_eq!(connect[..4], [5, 1, 0, 3]);
            let mut host = vec![0; connect[4] as usize];
            socket.read_exact(&mut host).await.unwrap();
            assert_eq!(host, b"api.telegram.org");
            assert_eq!(socket.read_u16().await.unwrap(), 443);
            socket
                .write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            drop(socket);
            rx.changed().await.unwrap();
            assert!(rx.borrow_and_update().contains(&format!("{wait} 秒")));
        }
    })
    .await
    .unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}
async fn exchange(listener: &TcpListener, method: &str, result: Value) -> Value {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        bytes.push(socket.read_u8().await.unwrap());
        assert!(bytes.len() < 8192)
    }
    let header = String::from_utf8(bytes).unwrap().to_lowercase();
    assert_eq!(
        header
            .split_whitespace()
            .nth(1)
            .unwrap()
            .rsplit('/')
            .next()
            .unwrap(),
        method
    );
    let len = header
        .lines()
        .find_map(|s| s.strip_prefix("content-length: "))
        .unwrap_or("0")
        .parse::<usize>()
        .unwrap();
    let mut body = vec![0; len];
    socket.read_exact(&mut body).await.unwrap();
    let response = json!({"ok":true,"result":result}).to_string();
    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}",response.len()).as_bytes()).await.unwrap();
    serde_json::from_slice(&body).unwrap_or(Value::Null)
}
#[tokio::test]
async fn teloxide_owner_duplicate_reply_offset() {
    let (_dir, db) = fixture();
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bot = Bot::with_client(
        "55:test",
        reqwest::Client::builder().no_proxy().build().unwrap(),
    )
    .set_api_url(
        format!("http://{}", server.local_addr().unwrap())
            .parse()
            .unwrap(),
    );
    let (tx, _rx) = watch::channel(String::new());
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = count.clone();
    let (quality, selected) = watch::channel("best".into());
    let task = tokio::spawn(poll(
        bot,
        db,
        42,
        "root".into(),
        tx,
        selected,
        move |cmd, pending| {
            assert_eq!(pending.quality, "720");
            assert!(matches!(cmd, remote::Command::Links(_)));
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok("收到链接".into())
        },
    ));
    timeout(Duration::from_secs(5),async {
 exchange(&server,"getme",json!({"id":55,"is_bot":true,"first_name":"bot","username":"local_bot","can_join_groups":false,"can_read_all_group_messages":false,"supports_inline_queries":false,"can_connect_to_business":false,"has_main_web_app":false})).await;
 let message=|id|json!({"message_id":1,"date":1712345678,"chat":{"id":id,"type":"private","first_name":"test"},"from":{"id":id,"first_name":"test","is_bot":false},"text":"/status"});
 let own=json!({"update_id":9,"message":message(42)});
 let req=exchange(&server,"getupdates",json!([{"update_id":8,"message":message(7)},own,own])).await;
 assert_eq!(req["timeout"],25);
 let reply=exchange(&server,"sendmessage",message(42)).await;
 assert_eq!(reply["chat_id"],42);assert_eq!(reply["text"],"当前目录暂无下载任务");
 quality.send_replace("720".into());
 let link=|id|{let mut msg=message(id);msg["text"]=json!("t.me/news/7");msg};
 let mine=json!({"update_id":11,"message":link(42)});
 assert_eq!(exchange(&server,"getupdates",json!([{"update_id":10,"message":link(7)},mine,mine])).await["offset"],10);
 assert_eq!(exchange(&server,"sendmessage",message(42)).await["text"],"收到链接");
 assert_eq!(exchange(&server,"getupdates",json!([])).await["offset"],12);
 assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst),1);
 }).await.unwrap();
    task.abort();
    let _ = task.await;
}

fn update(id: i64, text: &str) -> Value {
    json!({"update_id":id,"message":{"from":{"id":42,"is_bot":false},"chat":{"id":42,"type":"private"},"text":text}})
}

#[tokio::test]
async fn pending_redelivery_after_restart_then_no_duplicate() {
    for text in ["t.me/private_news/7", "/range -10 1 99", "/sync 3"] {
        let (dir, db) = fixture();
        let msg = update(15, text);
        let prepare =
            |db: &Store, root, msg: &Value| db.prepare_remote(42, 55, root, msg, "720".into());
        assert!(prepare(&db, "root", &msg).unwrap().is_some());
        assert!(prepare(&db, "other", &msg).is_err());
        assert!(prepare(&db, "root", &update(15, "/sync 77")).is_err());
        assert_eq!(
            db.bot_update(42, 55, "root".into(), update(15, "/pause 1"))
                .unwrap(),
            None
        );
        drop(db); // crash before dispatch
        let bytes = std::fs::read(dir.path().join("db")).unwrap();
        assert!(!bytes.windows(text.len()).any(|w| w == text.as_bytes()));
        let db = Arc::new(Store::open(&dir.path().join("db")).unwrap());
        let send = |db: Arc<Store>| {
            dispatch(
                db,
                42,
                55,
                "root".into(),
                msg.clone(),
                "best".into(),
                |_, key| {
                    assert_eq!(key.quality, "720");
                    Ok("done".into())
                },
            )
        };
        let (a, b) = tokio::join!(send(db.clone()), send(db.clone()));
        assert_eq!(
            [a.unwrap(), b.unwrap()]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>(),
            ["done"]
        );
        drop(db);
        let db = Store::open(&dir.path().join("db")).unwrap();
        assert!(prepare(&db, "root", &msg).unwrap().is_none());
        assert!(
            db.prepare_remote(42, 66, "root", &msg, "best".into())
                .unwrap()
                .is_some()
        );
    }
}

#[test]
fn pending_atomic_enqueue_and_sync_recovery() {
    let (dir, db) = fixture();
    let prepare = |db: &Store, id, text| {
        db.prepare_remote(42, 55, "root", &update(id, text), "best".into())
            .unwrap()
    };
    let key = prepare(&db, 11, "t.me/news/7").unwrap();
    let rows = || {
        vec![json!({"peer":"-10","message_id":7,"media_id":"photo:7","size":3,"path":"-10/7.jpg"})]
    };
    db.call(|c| { c.execute_batch("CREATE TEMP TRIGGER reject_seen BEFORE INSERT ON bot_seen BEGIN SELECT RAISE(ABORT,'test'); END;")?; Ok(()) }).unwrap();
    assert!(
        db.enqueue_remote(key.clone(), "root".into(), rows())
            .is_err()
    );
    assert_eq!(db.task_count(42).unwrap(), 0);
    db.call(|c| {
        c.execute_batch("DROP TRIGGER reject_seen")?;
        Ok(())
    })
    .unwrap();
    assert_eq!(db.enqueue_remote(key, "root".into(), rows()).unwrap(), 1);
    assert!(prepare(&db, 11, "t.me/news/7").is_none());
    let opts = json!({"mode":"incremental","downloadQuality":"360"});
    let id = db
        .add_subscription(42, -10, "root".into(), opts.clone())
        .unwrap();
    let key = prepare(&db, 12, "/sync 1").unwrap();
    let (run, _, rules) = db
        .begin_remote_sync(key.clone(), id, 1, "root".into())
        .unwrap();
    assert_eq!(rules, opts);
    assert_eq!(db.remote_scan_start(key.clone(), true, 4).unwrap(), 4);
    drop(db);
    let db = Store::open(&dir.path().join("db")).unwrap();
    assert_eq!(db.recover_sync(42).unwrap(), 1);
    let key = prepare(&db, 12, "/sync 1").unwrap();
    assert_eq!(
        db.begin_remote_sync(key.clone(), id, 1, "root".into())
            .unwrap()
            .0,
        run
    );
    assert_eq!(db.remote_scan_start(key.clone(), true, 9).unwrap(), 4);
    assert_eq!(db.remote_scan_start(key.clone(), false, 3).unwrap(), 3);
    db.end_remote_sync(key, run, "完成", 1).unwrap();
    assert!(prepare(&db, 12, "/sync 1").is_none());
    assert_eq!(
        db.subscriptions(42).unwrap()[0]["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn remote_retry_preserves_pending_but_rejection_is_terminal() {
    let (_dir, db) = fixture();
    let msg = update(1, "t.me/news/7");
    let send = |quality: &str, run: fn(remote::Command, Pending) -> remote::Outcome<String>| {
        dispatch(
            db.clone(),
            42,
            55,
            "root".into(),
            msg.clone(),
            quality.into(),
            run,
        )
    };
    assert!(
        send("360", |_, _| Err(remote::Failure::Retry(
            crate::storage::Error::Closed
        )))
        .await
        .is_err()
    );
    let reply = send("best", |_, pending| {
        assert_eq!(pending.quality, "360");
        Err(remote::Failure::Reply("无权限"))
    })
    .await
    .unwrap();
    assert_eq!(reply.as_deref(), Some("无权限"));
    assert!(send("best", |_, _| panic!()).await.unwrap().is_none());
}
