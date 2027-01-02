use super::*;
use crate::storage::access::{Evidence, Start};
use crate::storage::catalog::{Access, FileKey, Finding, Key, Local, Remote};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct MediaLog {
    method: String,
    target: String,
    range: Option<String>,
    status: u16,
    content_range: Option<String>,
    bytes: usize,
    id: i64,
}
struct State {
    db: Store,
    root: String,
    playback: LocalPlayback,
    handle: i64,
    log: Vec<MediaLog>,
}

fn script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("scripts/check-t1d-a2-local-playback.mjs")
}

fn node(args: &[&str]) -> String {
    let output = std::process::Command::new("node")
        .args(args)
        .output()
        .expect("node is required for the isolated Chromium fixture");
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if line.starts_with("ENCODED ") || line.starts_with("DECODED ") {
            println!("FIXTURE T1d A2 node {line}");
        }
    }
    assert!(
        output.status.success(),
        "isolated Chromium fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    stdout.into_owned()
}

fn respond(stream: &mut TcpStream, status: u16, headers: &[(String, String)], body: &[u8]) {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        416 => "Range Not Satisfiable",
        _ => "Status",
    };
    let mut head = format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\n");
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn empty(stream: &mut TcpStream, status: u16, headers: &[(&str, &str)]) {
    let pairs: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .chain(std::iter::once((
            "Content-Length".to_string(),
            "0".to_string(),
        )))
        .collect();
    respond(stream, status, &pairs, &[]);
}

fn serve_stream(mut stream: TcpStream, state: Arc<Mutex<State>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut raw = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if raw.windows(4).any(|window| window == b"\r\n\r\n") || raw.len() > 32768 {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let end = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map_or(raw.len(), |index| index + 4);
    let text = String::from_utf8_lossy(&raw[..end]);
    let mut lines = text.split("\r\n");
    let Some(first) = lines.next() else {
        return;
    };
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let target = parts.next().unwrap_or_default().to_string();
    let mut range = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_string());
            }
        }
    }
    if method == "GET" && (target == "/" || target == "/index.html") {
        let html = "<!doctype html><meta charset=\"utf-8\"><title>T1d A2 local playback</title><body></body>";
        let headers = vec![
            (
                "Content-Type".to_string(),
                "text/html; charset=utf-8".to_string(),
            ),
            ("Cache-Control".to_string(), "no-store".to_string()),
            ("Content-Length".to_string(), html.len().to_string()),
        ];
        respond(&mut stream, 200, &headers, html.as_bytes());
        return;
    }
    if target == "/favicon.ico" {
        respond(&mut stream, 204, &[], &[]);
        return;
    }
    if !matches!(method.as_str(), "GET" | "HEAD") {
        empty(&mut stream, 405, &[]);
        return;
    }
    let mut builder = Request::builder()
        .method(method.as_str())
        .uri(target.as_str())
        .header("origin", ORIGIN);
    if let Some(value) = &range {
        builder = builder.header("range", value.as_str());
    }
    let Ok(request) = builder.body(Vec::new()) else {
        empty(&mut stream, 400, &[]);
        return;
    };
    let Some((id, origin)) = access(&request, true) else {
        empty(&mut stream, 403, &[]);
        return;
    };
    let mut guard = state.lock().unwrap();
    if id != guard.handle {
        drop(guard);
        empty(&mut stream, 404, &[]);
        return;
    }
    let reply = guard
        .playback
        .read(&guard.db, 1, &guard.root, id, origin, &request);
    let Some(reply) = reply else {
        drop(guard);
        empty(&mut stream, 404, &[]);
        return;
    };
    let status = reply.status().as_u16();
    let mut headers = Vec::new();
    let mut content_range = None;
    for (name, value) in reply.headers() {
        if let Ok(text) = value.to_str() {
            let key = name.as_str().to_string();
            if key.eq_ignore_ascii_case("content-range") {
                content_range = Some(text.to_string());
            }
            headers.push((key, text.to_string()));
        }
    }
    let body = reply.body().clone();
    let bytes = body.len();
    guard.log.push(MediaLog {
        method,
        target,
        range,
        status,
        content_range,
        bytes,
        id,
    });
    drop(guard);
    respond(&mut stream, status, &headers, &body);
}

fn valid_candidates(db: &Store) -> i64 {
    db.call(|c| Ok(c.query_row("SELECT count(*) FROM valid_candidates", [], |r| r.get(0))?))
        .unwrap()
}

fn queue_row(db: &Store, root: &str, message: i32) -> Value {
    db.queue_rows(1, root.to_owned())
        .unwrap()
        .into_iter()
        .find(|row| row["message"] == message)
        .unwrap_or_else(|| panic!("missing queue row {message}"))
}

#[test]
fn a2_lost_group_isolated_local_playback() {
    let temp = tempfile::tempdir().unwrap();
    let media = temp.path().join("media");
    std::fs::create_dir_all(&media).unwrap();
    let source = temp.path().join("synthetic.webm");
    node(&[
        script().to_str().unwrap(),
        "encode",
        source.to_str().unwrap(),
    ]);
    let bytes = std::fs::read(&source).unwrap();
    assert!(bytes.len() >= 128 && bytes.len() <= 32768);

    let db = Store::open(&temp.path().join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &media).unwrap();
    let root: String = db
        .call(|c| {
            Ok(
                c.query_row("SELECT root FROM catalog_roots WHERE account=1", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    assert!(!root.is_empty());
    let _ = db.catalog_ticket(1, -7).unwrap();
    db.enqueue(
        1,
        root.clone(),
        vec![json!({
            "peer":"-7","message_id":1,"media_id":"document:4",
            "size":bytes.len(),"path":"clip.webm"
        })],
    )
    .unwrap();
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    let clip = Path::new(&root).join(job.row["path"].as_str().unwrap());
    std::fs::write(&clip, &bytes).unwrap();
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(
        db.complete_job(
            job,
            json!({
                "file":clip.canonicalize().unwrap(),"bytes":bytes.len(),
                "sha256":digest,"reused":0,"ms":1
            })
        )
        .unwrap()
    );
    let ticket = db.catalog_ticket(1, -7).unwrap();
    let raw = json!({
        "items":[{
            "id":1,"date":42,"chat":{"id":"-7","protected":false},
            "protected":false,
            "media":{"id":"document:4","kind":"video","mime":"video/webm","size":bytes.len()}
        }],
        "next_cursor":null
    });
    let (page, rows) = crate::links::intake::scanned_page(ticket, raw, None)
        .unwrap()
        .unwrap();
    let ticket = db.catalog_commit_preview(ticket, page, rows).unwrap();
    let (ticket, reviewed) = db
        .catalog_review(ticket, 1, |_, _| Access::Granted, |_| Finding::Present)
        .unwrap();
    assert_eq!(reviewed, 1);
    let cards = db.catalog_list(ticket, None, None, 10).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].local, Local::Available);
    assert_eq!(cards[0].remote, Remote::Normal);

    let root_sql = root.clone();
    db.call(move |c| {
        let tx = c.transaction()?;
        tx.execute(
            "INSERT INTO tracked_groups(account,peer,dialog,pinned,sort_key,revision,permission,visited)
             VALUES(1,-7,?,1,4,1,'allowed',9)",
            [r#"{"id":"-7","kind":"group","title":"fixture","protected":false}"#],
        )?;
        tx.execute(
            "INSERT INTO tracking_grants(account,peer,enabled,revision) VALUES(1,-7,1,1)",
            [],
        )?;
        tx.execute(
            "INSERT INTO tracking_grant_scope(account,peer,root,baseline,activated_at,mode,replacement)
             VALUES(1,-7,?,100,100,'all',0)",
            [&root_sql],
        )?;
        tx.execute(
            "INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,100)",
            [],
        )?;
        tx.execute(
            "INSERT INTO tracking_prepare(account,peer,revision) VALUES(1,-7,1)",
            [],
        )?;
        let metadata = json!({
            "peer":"-7","message_id":101,"media_id":"document:101",
            "name":"fixture.mp4","kind":"video","size":150,"downloadBlocked":null
        })
        .to_string();
        tx.execute(
            "INSERT INTO discovery_candidates(account,peer,grant_revision,message,item,version,source,published,rule_revision,root,directory,event,metadata)
             VALUES(1,-7,1,101,0,'document:101','document:101',101,0,?,'',NULL,?)",
            rusqlite::params![&root_sql, metadata],
        )?;
        let candidate = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO subscription_routes(candidate_id,account,peer,grant_revision,message,item,version,source,policy,policy_source,action,marked,relation,task_id,evidence,created)
             VALUES(?,1,-7,1,101,0,'document:101','document:101','mark','global','download',0,'none',NULL,'{}',1)",
            rusqlite::params![candidate],
        )?;
        let inserted = Store::insert_from(
            &tx,
            1,
            &root_sql,
            vec![json!({
                "peer":"-7","message_id":101,"media_id":"document:101",
                "size":150,"path":"-7/101.mp4"
            })],
            "subscription",
            Some(candidate),
        )?;
        assert_eq!(inserted, 1);
        tx.commit()?;
        Ok(())
    })
    .unwrap();
    assert_eq!(valid_candidates(&db), 1);
    let before = db.tracking(1).unwrap();
    assert_eq!(before.groups.len(), 1);
    let relation = &before.groups[0];
    assert_eq!(
        (
            relation.permission.as_str(),
            relation.revision,
            relation.pinned,
            relation.visited,
            relation.pending
        ),
        ("allowed", 1, true, 9, true)
    );
    let queued = queue_row(&db, &root, 101);
    assert_eq!(queued["state"], "waiting");
    assert_eq!(queued["attempt"], 0);
    assert_eq!(queued["writeAuthorized"], true);
    assert!(crate::links::access::guard(&db, 1, "-7").is_ok());

    let Start::Probe(check) = db
        .access_start(1, -7, Some((before.generation, 1)))
        .unwrap()
    else {
        panic!("expected access probe");
    };
    assert_eq!(
        check.finish(&db, Evidence::Lost).unwrap(),
        json!({"permission":"lost","revision":2,"status":"verified"})
    );
    let lost = db.tracking(1).unwrap();
    let relation = &lost.groups[0];
    assert_eq!(
        (
            relation.permission.as_str(),
            relation.revision,
            relation.pinned,
            relation.visited,
            relation.pending,
            relation.removed
        ),
        ("lost", 2, true, 9, true, false)
    );
    assert_eq!(valid_candidates(&db), 0);
    let paused = queue_row(&db, &root, 101);
    assert_eq!(paused["state"], "paused");
    assert_eq!(paused["reason"], "群组访问暂停");
    assert_eq!(paused["attempt"], 0);
    assert!(crate::links::access::guard(&db, 1, "-7").is_err());

    let mut worker = crate::ipc::tests::open("counts-denied").unwrap();
    let queue_before = db.queue_rows(1, root.clone()).unwrap();
    let mut automatic_claims = 0;
    for _ in 0..8 {
        assert!(crate::links::access::guard(&db, 1, "-7").is_err());
        assert!(
            crate::links::access::checked_group(
                &mut worker,
                &db,
                1,
                "-7",
                || Ok(()),
                |_| panic!("lost group must not be probed")
            )
            .is_err()
        );
        assert!(
            crate::links::access::history(
                &mut worker,
                &db,
                1,
                "-7",
                json!({"method":"history","peer":"-7"})
            )
            .is_err()
        );
        assert!(db.claim_scoped(1, root.clone(), true).unwrap().is_none());
        automatic_claims += 1;
        assert_eq!(db.queue_rows(1, root.clone()).unwrap(), queue_before);
    }
    let wire =
        crate::links::query(&mut worker, json!({"method":"status"})).unwrap()["requests"].clone();
    assert_eq!(wire, json!(0));

    let ticket = db.catalog_ticket(1, -7).unwrap();
    let cards = db.catalog_list(ticket, None, None, 10).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].local, Local::Available);
    assert_eq!(cards[0].remote, Remote::Normal);
    let key = FileKey {
        key: Key {
            message: 1,
            item: 0,
        },
        source: "document:4".into(),
        version: "document:4".into(),
    };
    let lease = db
        .catalog_playback(ticket, key)
        .unwrap()
        .expect("local playback lease must survive lost access");
    let playback = LocalPlayback::default();
    let handle = playback.insert(lease).unwrap();
    assert!((1_i64 << 51..1_i64 << 52).contains(&handle));
    assert_eq!(std::fs::read(&clip).unwrap(), bytes);

    let state = Arc::new(Mutex::new(State {
        db,
        root: root.clone(),
        playback,
        handle,
        log: Vec::new(),
    }));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let server_state = state.clone();
    let server = std::thread::spawn(move || {
        let mut handles = Vec::new();
        while !stop_thread.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let state = server_state.clone();
                    handles.push(std::thread::spawn(move || serve_stream(stream, state)));
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
        for handle in handles {
            let _ = handle.join();
        }
    });
    let url = format!("http://127.0.0.1:{port}");
    let decoded = node(&[
        script().to_str().unwrap(),
        "decode",
        &url,
        &handle.to_string(),
    ]);
    assert!(decoded.contains("DECODED "));
    stop.store(true, Ordering::Relaxed);
    server.join().unwrap();

    let guard = state.lock().unwrap();
    assert!(!guard.log.is_empty(), "browser made no media request");
    assert!(guard.log.iter().all(|entry| entry.id == handle));
    assert!(
        guard
            .log
            .iter()
            .all(|entry| entry.target == format!("/{handle}"))
    );
    let ranged: Vec<_> = guard
        .log
        .iter()
        .filter(|entry| entry.range.is_some())
        .collect();
    assert!(!ranged.is_empty(), "browser sent no Range request");
    let full = ranged
        .iter()
        .find(|entry| entry.range.as_deref() == Some("bytes=0-"))
        .expect("missing initial bytes=0- Range request");
    assert_eq!(full.method, "GET");
    assert_eq!(full.status, 206);
    assert_eq!(full.bytes, bytes.len());
    assert_eq!(
        full.content_range.as_deref(),
        Some(format!("bytes 0-{}/{}", bytes.len() - 1, bytes.len()).as_str())
    );
    assert!(ranged.iter().any(|entry| entry.status == 206));
    let logged = guard.log.len();
    let full_range = full.range.clone().unwrap();
    let full_status = full.status;
    let content_range = full.content_range.clone().unwrap();
    guard.playback.release(handle);
    let request = Request::builder()
        .uri(format!("/{handle}"))
        .header("origin", ORIGIN)
        .header("range", "bytes=0-3")
        .body(Vec::new())
        .unwrap();
    let after_release = {
        let view = &*guard;
        view.playback
            .read(&view.db, 1, &view.root, handle, ORIGIN, &request)
    };
    assert!(
        after_release.is_none(),
        "released local handle still readable"
    );
    let after = guard.db.tracking(1).unwrap();
    let relation = &after.groups[0];
    assert_eq!(
        (
            relation.permission.as_str(),
            relation.revision,
            relation.pinned,
            relation.visited,
            relation.pending,
            relation.removed
        ),
        ("lost", 2, true, 9, true, false)
    );
    assert_eq!(queue_row(&guard.db, &root, 101), paused);
    assert_eq!(guard.db.task_count(1).unwrap(), 2);
    assert_eq!(std::fs::read(&clip).unwrap(), bytes);
    println!(
        "FIXTURE T1d A2 lost-group local playback: background_rounds=8 wire_requests={wire} automatic_claim_calls={automatic_claims} leases=0 tasks=2 paused={} file_bytes={} handle_local=true range={full_range} status={full_status} content_range=\"{content_range}\" decoded=300x150 duration=1 ended=1 media_requests={logged}",
        paused["reason"],
        bytes.len(),
    );
}
