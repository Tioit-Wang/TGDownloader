use super::*;
use serde_json::json;
use std::fs;

mod roundtrip;

const LEN: usize = 300_001;
fn fixture() -> (tempfile::TempDir, Store, String, i64) {
    fixture_with_data(vec![7u8; LEN])
}
fn fixture_with_data(data: Vec<u8>) -> (tempfile::TempDir, Store, String, i64) {
    assert_eq!(data.len(), LEN);
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("index.db")).unwrap();
    let dir = tmp.path().join("media");
    fs::create_dir(&dir).unwrap();
    let root = dir.to_str().unwrap().to_owned();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &dir).unwrap();
    db.volume_reserve(Some(1)).unwrap();
    db.set_sharing_policy(1, None, Some("review".into()))
        .unwrap();
    let row =
        json!({"peer":"-1","message_id":1,"media_id":"video:77","size":LEN,"path":"clip.mp4"});
    assert_eq!(
        db.enqueue_legacy_fixture(1, root.clone(), vec![row])
            .unwrap(),
        1
    );
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    let id = job.id;
    let path = dir.join("clip.mp4");
    fs::write(&path, &data).unwrap();
    let digest: String = Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"bytes":LEN,"sha256":digest,"ms":1,"reused":0,"owns_file":true})).unwrap());
    (tmp, db, root, id)
}
fn counts(db: &Store) -> (i64, i64, i64, i64) {
    db.call(|c|Ok(c.query_row("SELECT (SELECT count(*) FROM tasks),(SELECT count(*) FROM receipts),(SELECT count(*) FROM sharing_entities),(SELECT count(*) FROM media_copies)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?)).unwrap()
}
#[test]
fn independent_concurrent_copies_survive_reopen() {
    let (tmp, db, root, id) = fixture();
    let before = db.sharing_policy(1, Some(-1)).unwrap();
    let original = Path::new(&root).join("clip.mp4");
    let old = files::stamp(&File::open(&original).unwrap()).unwrap();
    std::thread::scope(|s| {
        for _ in 0..2 {
            s.spawn(|| save(&db, 1, &root, id, || Ok(())).unwrap());
        }
    });
    drop(db);
    let db = Store::open(&tmp.path().join("index.db")).unwrap();
    assert_eq!(counts(&db), (1, 1, 3, 2));
    assert_eq!(before, db.sharing_policy(1, Some(-1)).unwrap());
    let paths=db.call(move |c|{
        let mut query=c.prepare("SELECT m.path FROM media_copies m JOIN sharing_entities e USING(account,path,bytes,digest)
        JOIN catalog_completed v ON v.local_id=m.task_id AND v.task_root=m.root AND v.account=m.account AND v.peer=m.peer AND v.message=m.message AND v.media=m.media AND v.path=m.source_path AND v.digest=m.digest AND v.bytes=m.bytes AND v.receipt_copy=m.receipt_copy
        WHERE m.account=1 AND m.task_id=?")?;
        Ok(query.query_map([id],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?)
    }).unwrap();
    assert_eq!(paths.len(), 2);
    let mut stamps = vec![old];
    for p in &paths {
        let file = checked(&root, p, LEN as u64).unwrap();
        let stamp = files::stamp(&File::open(&file).unwrap()).unwrap();
        assert!(!stamps.contains(&stamp));
        stamps.push(stamp);
        assert_eq!(fs::read(file).unwrap(), vec![7u8; LEN]);
    }
    fs::write(&paths[0], b"changed").unwrap();
    assert_eq!(fs::read(&paths[1]).unwrap(), vec![7u8; LEN]);
    assert_eq!(fs::read(original).unwrap(), vec![7u8; LEN]);
    println!(
        "FIXTURE before F0 -> reopen F0,F1,F2 distinct handles, 300001 bytes each; modify F1 only; task=1 receipt=1 policy unchanged"
    );
}
#[test]
fn reject_invalid_scope_low_space_and_equal_length_tampering() {
    let (_tmp, db, root, id) = fixture();
    assert!(save(&db, 2, &root, id, || Ok(())).is_err());
    assert!(save(&db, 1, "wrong", id, || Ok(())).is_err());
    db.volume_reserve(Some(8192)).unwrap();
    assert!(save(&db, 1, &root, id, || Ok(())).is_err());
    db.volume_reserve(Some(1)).unwrap();
    fs::write(Path::new(&root).join("clip.mp4"), vec![8u8; LEN]).unwrap();
    assert_eq!(save(&db, 1, &root, id, || Ok(())), Err(STALE));
    assert_eq!(counts(&db), (1, 1, 1, 0));
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
}
#[test]
fn stale_commit_rolls_back_only_new_file() {
    let (_tmp, db, root, id) = fixture();
    for sql in [
        "UPDATE sharing_entities SET generation=generation+1",
        "UPDATE login_generation SET generation=generation+1",
        "UPDATE catalog_roots SET epoch=epoch+1",
        "UPDATE tasks SET attempt=attempt+1",
        "UPDATE receipts SET finished=finished+1",
    ] {
        let mut reached = false;
        assert_eq!(
            save(&db, 1, &root, id, || {
                reached = true;
                db.call(move |c| Ok(c.execute(sql, [])?)).unwrap();
                Ok(())
            }),
            Err(STALE)
        );
        assert!(reached);
        assert_eq!(counts(&db), (1, 1, 1, 0));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }
    assert!(
        save(&db, 1, &root, id, || panic!(
            "stale receipt must fail on load"
        ))
        .is_err()
    );
    println!("FIXTURE entity/login/root/attempt/receipt races rejected; pending files=0");
}

#[test]
fn shared_source_uses_bound_path_and_keeps_both_receipts() {
    let (_tmp, db, root, _) = fixture();
    let row =
        json!({"peer":"-2","message_id":2,"media_id":"video:77","size":LEN,"path":"other.mp4"});
    db.enqueue_legacy_fixture(1, root.clone(), vec![row])
        .unwrap();
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    let id = job.id;
    let receipt=db.call(|c|Ok(c.query_row("SELECT path,digest,generation FROM sharing_entities",[],|r|Ok(json!({
        "file":r.get::<_,String>(0)?,"sha256":r.get::<_,String>(1)?,"sharing_generation":r.get::<_,i64>(2)?,
        "bytes":LEN,"reused":LEN,"owns_file":false,"ms":1
    })))?)).unwrap();
    assert!(db.complete_job(job, receipt).unwrap());
    save(&db, 1, &root, id, || Ok(())).unwrap();
    assert_eq!(counts(&db), (2, 2, 2, 1));
    assert!(db.call(move|c|Ok(c.prepare("SELECT 1 FROM media_copies WHERE task_id=? AND peer=-2 AND message=2 AND media='video:77'")?.exists([id])?)).unwrap());
    db.call(|c|Ok(c.execute_batch("CREATE TEMP TRIGGER reject_copy BEFORE INSERT ON media_copies BEGIN SELECT raise(ABORT,'fixture'); END;")?)).unwrap();
    assert!(save(&db, 1, &root, id, || Ok(())).is_err());
    assert_eq!(counts(&db), (2, 2, 2, 1));
    assert_eq!(fs::read_dir(root).unwrap().count(), 2);
}

#[test]
fn reference_added_before_rollback_protects_copy_even_without_receipt() {
    let (_tmp, db, root, id) = fixture();
    let mut reserved = None;
    let result = save(&db, 1, &root, id, || {
        let path = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with("copy-"))
            .unwrap()
            .path()
            .canonicalize()
            .unwrap();
        let dest = path.to_str().unwrap().to_owned();
        db.call(move |c| {
            c.execute("DELETE FROM receipts", [])?;
            c.execute(
                "UPDATE tasks SET receipt_path=NULL, receipt_copy=json_set(receipt_copy,'$[0]',?)",
                [dest],
            )?;
            Ok(())
        })
        .unwrap();
        reserved = Some(path);
        Err(STALE)
    });
    assert_eq!(result, Err(STALE));
    assert_eq!(counts(&db), (1, 0, 1, 0));
    assert_eq!(fs::read(reserved.unwrap()).unwrap(), vec![7; LEN]);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    println!(
        "FIXTURE reference added after transfer, receipts=0, completed repair edge=1, files retained=2"
    );
}
