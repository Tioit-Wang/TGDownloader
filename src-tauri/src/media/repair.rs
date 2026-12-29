use super::*;
use crate::links::download::verify;

fn repair(store: &Store, db: &Connection, user: i64, root: &str) -> Result<usize> {
    let mut count = 0;
    let mut cursor = 0;
    loop {
        // Release each WAL snapshot before hashing potentially large files.
        let batch=(||->rusqlite::Result<Vec<_>>{
 let mut q=db.prepare("SELECT rowid,bytes,receipt_copy FROM tasks t WHERE account=?1 AND root=?2 AND state='completed' AND rowid>?3 AND receipt_copy IS NOT NULL AND NOT EXISTS(SELECT 1 FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path)) ORDER BY rowid LIMIT 64")?;
 q.query_map(params![user,root,cursor],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect()
 })().map_err(|_|"无法读取待修复索引")?;
        if batch.is_empty() {
            break;
        }
        for (id, size, copy) in batch {
            cursor = id;
            let Ok((path, digest, reused, ms, finished)) =
                serde_json::from_str::<(String, String, i64, i64, i64)>(&copy)
            else {
                continue;
            };
            if size <= 0 || ms < 0 || finished <= 0 || checked(root, &path, size as u64).is_err() {
                continue;
            }
            // Stored receipts are absolute. The download verifier accepts only
            // paths relative to the checked media root, including on Windows.
            let Ok(base) = Path::new(root).canonicalize() else {
                continue;
            };
            let Ok(relative) = Path::new(&path).strip_prefix(&base) else {
                continue;
            };
            let row = json!({"path":relative,"size":size});
            let reply = json!({"bytes":size,"sha256":digest,"reused_bytes":reused});
            if !verify(&base, &row, &reply).is_ok_and(|(actual, _)| actual == path) {
                continue;
            }
            let dir = root.to_owned();
            count+=store.call(move|c|Ok(c.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms,finished)
 SELECT account,CAST(peer AS TEXT),message,media,?1,bytes,?2,?3,?4,?5 FROM tasks t WHERE rowid=?6 AND account=?7 AND root=?8 AND bytes=?9 AND receipt_copy=?10 AND state='completed' AND (receipt_path IS NULL OR receipt_path=?1)
 AND NOT EXISTS(SELECT 1 FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path))",params![path,digest,reused,ms,finished,id,user,dir,size,copy])?)).map_err(|_|"写入修复记录失败，请刷新概览")?;
        }
    }
    Ok(count)
}
#[tauri::command]
pub async fn repair_index(app: tauri::AppHandle) -> Result<usize> {
    static GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _guard = GATE.try_acquire().map_err(|_| "正在修复索引")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (store, user, root) = context(&app)?;
        let db = reader(&crate::workspace::data_dir(&app)?.join("tasks.db"))?;
        repair(&store, &db, user, &root)
    })
    .await
    .map_err(|_| "索引修复线程异常")?
}

#[test]
fn restore_missing_receipt_only_after_verification() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    let dbpath = tmp.path().join("db");
    let store = Store::open(&dbpath).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    let file = tmp.path().join("test.jpg");
    std::fs::write(&file, b"abc").unwrap();
    let file = file.canonicalize().unwrap();
    let item = json!({"peer":"-7","message_id":2,"media_id":"photo:4","size":3,"path":"test.jpg"});
    store.enqueue(1, root.clone(), vec![item]).unwrap();
    let job = store.claim_next(1, root.clone()).unwrap().unwrap();
    assert!(store.complete_job(job,json!({"file":file,"bytes":3,"reused":2,"ms":37,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"})).unwrap());
    let db = reader(&dbpath).unwrap();
    let before = stats::aggregate(&db, 1, &root).unwrap();
    store
        .call(|c| {
            c.execute("DELETE FROM receipts", [])?;
            Ok(())
        })
        .unwrap();
    drop(store);
    let store = Store::open(&dbpath).unwrap();
    assert_eq!(stats::aggregate(&db, 1, &root).unwrap()["missing"], 1);
    std::fs::write(&file, b"xyz").unwrap();
    assert_eq!(repair(&store, &db, 1, &root).unwrap(), 0);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(repair(&store, &db, 1, &root).unwrap(), 0);
    std::fs::write(&file, b"abc").unwrap();
    assert_eq!(repair(&store, &db, 2, &root).unwrap(), 0);
    assert_eq!(repair(&store, &db, 1, "other").unwrap(), 0);
    assert_eq!(repair(&store, &db, 1, &root).unwrap(), 1);
    assert_eq!(repair(&store, &db, 1, &root).unwrap(), 0);
    assert_eq!(stats::aggregate(&db, 1, &root).unwrap(), before);
    assert_eq!(
        db.query_row("SELECT reused,elapsed_ms FROM receipts", [], |r| Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?
        )))
        .unwrap(),
        (2, 37)
    );
}
