use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use tg_downloader::storage::{
    Store,
    queue::{Control, Stop},
};

fn rows() -> Vec<Value> {
    (1..=3).map(|n|json!({"peer":"-7","message_id":n,"media_id":format!("photo:{n}"),"size":3,"path":format!("{n}.jpg")})).collect()
}
fn receipt(dir: &str, n: i64) -> Value {
    let file = Path::new(dir).join(format!("{n}.jpg"));
    let bytes = n.to_string().repeat(3);
    fs::File::create_new(&file)
        .unwrap()
        .write_all(bytes.as_bytes())
        .unwrap();
    let digest = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    json!({"file":file.canonicalize().unwrap(),"bytes":3,"sha256":digest,"reused":0,"ms":1})
}
fn writer(dir: String) {
    assert!(fs::read_dir(&dir).unwrap().next().is_none());
    let db = Store::open(&Path::new(&dir).join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    assert_eq!(db.enqueue(1, dir.clone(), rows()).unwrap(), 3);
    for n in 1..=3 {
        let job = db.claim_next(1, dir.clone()).unwrap().unwrap();
        assert_eq!(job.id, n);
        let key = db.reserve(&job).unwrap().unwrap();
        match n {
            1 => {
                db.settle(1, key, 0).unwrap();
                assert!(db.complete_job(job, receipt(&dir, n)).unwrap());
            }
            2 => fs::write(Path::new(&dir).join("2.part"), b"22").unwrap(),
            _ => assert!(db.stop_job(job, Stop::Failed("fixture".into())).unwrap()),
        }
    }
    println!("QUEUE_READY");
    std::io::stdout().flush().unwrap();
    std::thread::park_timeout(Duration::from_secs(20));
    panic!("parent did not stop test writer");
}
#[test]
fn forced_exit_reopen_retry() {
    if let Ok(dir) = std::env::var("TGD_CRASH_FIXTURE") {
        return writer(dir);
    }
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().to_str().unwrap().to_owned();
    let path = temp.path().join("tasks.db");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "forced_exit_reopen_retry", "--nocapture"])
        .env("TGD_CRASH_FIXTURE", &dir)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let out = BufReader::new(child.stdout.take().unwrap());
    assert!(
        out.lines()
            .any(|line| line.unwrap().ends_with("QUEUE_READY"))
    );
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    assert!(temp.path().join("tasks.db-wal").metadata().unwrap().len() > 0);
    let db = Store::open(&path).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 1);
    assert_eq!(db.recover_queue(1).unwrap(), 0);
    assert_eq!(db.enqueue(1, dir.clone(), rows()).unwrap(), 0);
    let list = db.queue_rows(1, dir.clone()).unwrap();
    assert_eq!(list.len(), 3);
    for (id, state) in [(1, "completed"), (2, "paused"), (3, "failed")] {
        assert_eq!(list.iter().find(|r| r["id"] == id).unwrap()["state"], state);
    }
    assert_eq!(fs::read(temp.path().join("2.part")).unwrap(), b"22");
    println!(
        "PASS killed child with WAL, recovered once, duplicate enqueue +0, completed/paused/failed, partial intact"
    );
    for (id, action) in [(2, Control::Resume), (3, Control::Retry)] {
        assert!(db.control(1, id, action).unwrap());
        let job = db.claim_next(1, dir.clone()).unwrap().unwrap();
        assert_eq!((job.id, job.attempt), (id, 2));
        let key = db.reserve(&job).unwrap().unwrap();
        let r = receipt(&dir, id);
        let mut stale = job.clone();
        stale.attempt = 1;
        assert!(!db.complete_job(stale, r.clone()).unwrap());
        db.settle(1, key, 0).unwrap();
        assert!(db.complete_job(job, r).unwrap());
    }
    drop(db);
    let audit =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let count = |sql| audit.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(
        count("SELECT count(*) FROM tasks WHERE state='completed'"),
        3
    );
    assert_eq!(count("SELECT count(*) FROM receipts"), 3);
    assert_eq!(
        count("SELECT sum(coalesce(effective,reserved)) FROM traffic"),
        15
    );
    assert_eq!(count("SELECT sum(effective) FROM traffic"), 9);
    for n in 1..=3 {
        let (file, digest): (String, String) = audit
            .query_row(
                "SELECT path,digest FROM receipts WHERE message=?",
                [n],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let bytes = fs::read(file).unwrap();
        assert_eq!(bytes, n.to_string().repeat(3).as_bytes());
        assert_eq!(
            digest,
            Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
    }
    println!(
        "PASS resume/retry, stale attempts rejected, 3 synthetic files and 3 receipt hashes matched; 9 confirmed + 6 retained bytes"
    );
}

#[test]
fn published_before_queue_commit_at_full_quota() {
    if let Ok(dir) = std::env::var("TGD_PUBLISHED_FIXTURE") {
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        let db = Store::open(&Path::new(&dir).join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.quota(1, Some([6, 6, 0, 0])).unwrap();
        db.enqueue(1, dir.clone(), rows()).unwrap();
        for n in 1..=2 {
            let job = db.claim_next(1, dir.clone()).unwrap().unwrap();
            let key = db.reserve(&job).unwrap().unwrap();
            let mut r = receipt(&dir, n);
            r["at"] = json!(job.id);
            r["owns_file"] = json!(true);
            if n == 1 {
                let mut wrong = r.clone();
                wrong["at"] = json!(job.id + 1);
                assert!(db.settle_verified(&job, key, &wrong).is_err());
                db.settle_verified(&job, key, &r).unwrap();
            } else {
                // Synthetic publisher's durable completion record, not IPC progress.
                fs::write(Path::new(&dir).join("published.json"), r.to_string()).unwrap();
            }
        }
        println!("PUBLISHED_READY");
        std::io::stdout().flush().unwrap();
        std::thread::park_timeout(Duration::from_secs(20));
        panic!("parent did not stop publisher");
    }
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().to_str().unwrap().to_owned();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "published_before_queue_commit_at_full_quota",
            "--nocapture",
        ])
        .env("TGD_PUBLISHED_FIXTURE", &dir)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    assert!(
        BufReader::new(child.stdout.take().unwrap())
            .lines()
            .any(|line| line.unwrap().ends_with("PUBLISHED_READY"))
    );
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    let path = temp.path().join("tasks.db");
    let db = Store::open(&path).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 2);
    assert_eq!(db.quota(1, None).unwrap()["today"], 6);
    for n in 1..=2 {
        assert!(db.control(1, n, Control::Resume).unwrap());
        let job = db.claim_next(1, dir.clone()).unwrap().unwrap();
        assert_eq!((job.id, job.attempt), (n, 2));
        assert!(db.reserve(&job).unwrap().is_err());
        let existing = db.verified_delivery(&job).unwrap();
        assert_eq!(existing.is_some(), n == 1);
        let r: Value = existing.unwrap_or_else(|| {
            serde_json::from_slice(&fs::read(temp.path().join("published.json")).unwrap()).unwrap()
        });
        let file = temp.path().join(format!("{n}.jpg")).canonicalize().unwrap();
        assert_eq!(r["file"], json!(file));
        let bytes = fs::read(file).unwrap();
        assert_eq!(r["bytes"], bytes.len());
        let digest = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        assert_eq!(r["sha256"], digest);
        let mut stale = job.clone();
        stale.attempt = 1;
        assert!(!db.recover_delivery(&stale, &r).unwrap());
        assert!(!db.complete_job(stale, r.clone()).unwrap());
        assert_eq!(db.recover_delivery(&job, &r).unwrap(), n == 2);
        assert!(!db.recover_delivery(&job, &r).unwrap());
        assert!(db.complete_job(job, r).unwrap());
    }
    let next = db.claim_next(1, dir).unwrap().unwrap();
    assert!(db.reserve(&next).unwrap().is_err());
    assert_eq!(db.quota(1, None).unwrap()["confirmed"], 6);
    drop(db);
    let audit =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let counts: (i64,i64,i64) = audit.query_row("SELECT (SELECT count(*) FROM receipts), (SELECT count(*) FROM traffic), (SELECT count(*) FROM pending_delivery)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
    assert_eq!(counts, (2, 2, 0));
}
