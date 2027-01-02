use super::*;
use crate::storage::queue::Job;
use crate::storage::sharing;

#[cfg(test)]
mod tests;

// Only use a local receipt after the current message has passed validate_source.
pub(super) fn find(db: &Store, root: &Path, job: &Job, start: Instant) -> Result<Option<Value>> {
    let canonical_root = root.canonicalize().map_err(|_| "下载目录不可用")?;
    let target = job.clone();
    let candidates = db
        .call(move |db| {
            let tx = db.transaction()?;
            sharing::candidates(&tx, &target)
        })
        .map_err(|_| "查询媒体回执失败")?;
    for candidate in candidates {
        if Path::new(&candidate.root).canonicalize().ok().as_ref() != Some(&canonical_root)
            || candidate.open().is_err()
        {
            continue;
        }
        return Ok(Some(json!({
            "at":job.id,"bytes":candidate.bytes,"total":candidate.bytes,
            "file":candidate.path,"sha256":candidate.digest,"reused":candidate.bytes,
            "ms":start.elapsed().as_millis() as u64,"sharing_generation":candidate.generation
        })));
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
    let path = root.join(first.row["path"].as_str().unwrap());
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
    std::fs::write(&path, b"xyz").unwrap();
    assert!(find(&db, root, &third, Instant::now()).unwrap().is_none());
    std::fs::remove_file(path).unwrap();
    assert!(find(&db, root, &third, Instant::now()).unwrap().is_none());
}

// Only the explicit removal command owns the confirmation and the IMMEDIATE
// transaction around cleanup. Never initiate cleanup from a reuse decision.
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

#[test]
fn cleanup_wire_requires_explicit_success() {
    let mut worker = crate::ipc::tests::open("cleanup").unwrap();
    let item = json!({"peer":"-7","message_id":1,"media_id":"photo:77","size":3,"path":"-7/1_photo_77.jpg","layout":"{group}/{file}"});
    assert!(cleanup(&mut worker, &item, &"b".repeat(64)).is_err());
    cleanup(&mut worker, &item, &"a".repeat(64)).unwrap();
}
