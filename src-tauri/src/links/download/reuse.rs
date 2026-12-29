use super::*;
use crate::storage::queue::Job;
use rusqlite::params;

// Only use a local receipt after the current message has passed validate_source.
pub(super) fn find(db: &Store, root: &Path, job: &Job, start: Instant) -> Result<Option<Value>> {
    lookup(db, root, job, start, None)
}
pub(super) fn lookup(
    db: &Store,
    root: &Path,
    job: &Job,
    start: Instant,
    hash: Option<&str>,
) -> Result<Option<Value>> {
    let directory = root.to_str().ok_or("媒体目录不可用")?.to_owned();
    let account = job.account;
    let media = job.row["media_id"]
        .as_str()
        .ok_or("媒体标识缺失")?
        .to_owned();
    let size = job.row["size"].as_i64().ok_or("大小未知")?;
    let (column, key) = match hash {
        Some(h) => ("digest", h.to_owned()),
        None => ("media", media),
    };
    let candidates=db.call(move|conn|{
        let mut stmt=conn.prepare(&format!("SELECT DISTINCT r.path,r.digest FROM receipts r JOIN tasks t
        ON t.account=r.account AND t.peer=CAST(r.peer AS INTEGER) AND t.message=r.message AND t.media=r.media AND (t.receipt_path IS NULL OR r.path=t.receipt_path)
        WHERE r.account=? AND r.{column}=? AND r.bytes=? AND t.root=? AND t.state='completed'
        ORDER BY r.finished DESC LIMIT 8"))?;
        let rows=stmt.query_map(params![account,key,size,directory],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }).map_err(|_|"查询媒体回执失败")?;
    if candidates.is_empty() {
        return Ok(None);
    }
    let base = root.canonicalize().map_err(|_| "目录不可用")?;
    for (path, digest) in candidates {
        let Ok(relative) = Path::new(&path).strip_prefix(&base) else {
            continue;
        };
        if relative
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            continue;
        }
        let row = json!({"path":relative,"size":size});
        let reply = json!({"bytes":size,"reused_bytes":size,"sha256":digest});
        if let Ok((file, sha)) = verify(&base, &row, &reply)
            && file == path
        {
            return Ok(Some(
                json!({"at":job.id,"bytes":size,"total":size,"file":file,"sha256":sha,"reused":size,"ms":start.elapsed().as_millis() as u64}),
            ));
        }
    }
    Ok(None)
}

#[test]
fn cross_group_reuse_checks_disk_and_keeps_both_sources() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let directory = root.to_str().unwrap().to_string();
    let db = Store::open(&root.join("tasks.db")).unwrap();
    let item = |peer: i64| json!({"peer":peer.to_string(),"message_id":1,"media_id":"photo:77","size":3,"path":format!("{peer}/1_photo_77.jpg")});
    db.register(1, "a".repeat(64)).unwrap();
    db.register(2, "b".repeat(64)).unwrap();
    assert_eq!(
        db.enqueue(
            1,
            directory.clone(),
            vec![item(-1), item(-1), item(-2), item(-3)]
        )
        .unwrap(),
        3
    );
    let first = db.claim_next(1, directory.clone()).unwrap().unwrap();
    std::fs::create_dir(root.join("-1")).unwrap();
    let path = root.join("-1/1_photo_77.jpg");
    std::fs::write(&path, b"abc").unwrap();
    let file = path.canonicalize().unwrap().to_str().unwrap().to_string();
    let receipt = json!({"file":file,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","bytes":3,"reused":0,"ms":1});
    assert!(db.complete_job(first, receipt).unwrap());
    let second = db.claim_next(1, directory.clone()).unwrap().unwrap();
    let found = find(&db, root, &second, Instant::now()).unwrap().unwrap();
    assert_eq!(found["reused"], 3);
    assert_eq!(found["file"], file);
    assert!(db.complete_job(second, found).unwrap());
    let rows = db.queue_rows(1, directory.clone()).unwrap();
    assert_eq!(rows.iter().filter(|r| r["path"] == file).count(), 2);
    assert_eq!(
        db.call(|c| Ok(
            c.query_row("SELECT count(DISTINCT peer) FROM receipts", [], |r| r
                .get::<_, i64>(0))?
        ))
        .unwrap(),
        2
    );
    db.enqueue(2, directory.clone(), vec![item(-1)]).unwrap();
    let other = db.claim_next(2, directory.clone()).unwrap().unwrap();
    assert!(find(&db, root, &other, Instant::now()).unwrap().is_none());
    let third = db.claim_next(1, directory).unwrap().unwrap();
    let mut different = third.clone();
    different.row["media_id"] = json!("document:88");
    assert!(
        find(&db, root, &different, Instant::now())
            .unwrap()
            .is_none()
    );
    let sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let by_hash = lookup(&db, root, &different, Instant::now(), Some(sha))
        .unwrap()
        .unwrap();
    assert_eq!(by_hash["file"], file);
    assert!(!unreferenced(&db, file.clone()).unwrap());
    assert!(
        lookup(&db, root, &different, Instant::now(), Some(&"0".repeat(64)))
            .unwrap()
            .is_none()
    );
    std::fs::write(&path, b"xyz").unwrap();
    assert!(find(&db, root, &third, Instant::now()).unwrap().is_none());
    std::fs::remove_file(path).unwrap();
    assert!(find(&db, root, &third, Instant::now()).unwrap().is_none());
}

pub(super) fn cleanup(worker: &mut Worker, row: &Value, sha: &str) -> Result<()> {
    let item = json!({"peer":row["peer"],"message_id":row["message_id"],"media_id":row["media_id"],"size":row["size"],"path":row["path"]});
    let id = worker
        .send(
            json!({"method":"cleanup","item":item,"sha256":sha}),
            Duration::from_secs(1800),
        )
        .map_err(|_| "无法提交清理请求")?;
    let event = worker.receive().map_err(|_| "清理结果未知，请核对文件")?;
    if event.id != id || event.kind != Kind::Result || event.data != true {
        return Err("文件归属或哈希未通过复核，未执行清理");
    }
    Ok(())
}
pub(super) fn unreferenced(db: &Store, path: String) -> Result<bool> {
    db.call(move |c| {
        Ok(c.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM receipts WHERE path=? COLLATE NOCASE)",
            [path],
            |r| r.get(0),
        )?)
    })
    .map_err(|_| "文件引用检查失败")
}

#[test]
fn cleanup_wire_requires_explicit_success() {
    let mut worker = crate::ipc::tests::open("cleanup").unwrap();
    let item = json!({"peer":"-7","message_id":1,"media_id":"photo:77","size":3,"path":"-7/1_photo_77.jpg","layout":"{group}/{file}"});
    assert!(cleanup(&mut worker, &item, &"b".repeat(64)).is_err());
    cleanup(&mut worker, &item, &"a".repeat(64)).unwrap();
}
