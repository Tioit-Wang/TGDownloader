pub(crate) mod edges;
use super::*;
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::io::Read;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

fn snapshot(db: &Store, user: i64, root: String, id: i64) -> Result<Value> {
    db.call(move |c| snapshot_in(c, user, &root, id))
        .map_err(|_| "任务不存在或状态已变化")
}
fn snapshot_in(
    c: &rusqlite::Connection,
    user: i64,
    root: &str,
    id: i64,
) -> crate::storage::Result<Value> {
    // Never infer a receipt by media identity if the selected task lost its path.
    const QUERY: &str = "SELECT t.peer,t.message,t.media,t.state,t.bytes,r.path,r.digest,
        o.peer,o.message,o.media,o.relative,
        r.rowid,r.bytes,e.generation,t.attempt,t.receipt_copy,
        EXISTS(SELECT 1 FROM catalog_completed v WHERE v.local_id=t.rowid),
        (SELECT generation FROM login_generation), (SELECT epoch FROM catalog_roots WHERE account=t.account)
        FROM tasks t LEFT JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts
          WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media
          AND path=t.receipt_path LIMIT 1)
        LEFT JOIN file_owners o ON o.account=t.account AND o.path=r.path AND o.digest=r.digest
        LEFT JOIN sharing_entities e ON e.account=r.account AND e.path=r.path AND e.digest=r.digest AND e.bytes=r.bytes
        WHERE t.account=? AND t.root=? AND t.rowid=? AND t.account IN (SELECT id FROM active_accounts)
          AND t.state IN ('completed','removed')
          AND NOT EXISTS (SELECT 1 FROM workspace_roots w WHERE w.account=t.account AND w.root<>t.root)";
    let mut row = c.query_row(QUERY, params![user, root, id], |r| {
            Ok(json!({
                "id":id,"peer":r.get::<_,i64>(0)?.to_string(),"message":r.get::<_,i32>(1)?,
                "media":r.get::<_,String>(2)?,"state":r.get::<_,String>(3)?,"size":r.get::<_,i64>(4)?,
                "file":r.get::<_,Option<String>>(5)?,"digest":r.get::<_,Option<String>>(6)?,
                "owner":{"peer":r.get::<_,Option<String>>(7)?,"message_id":r.get::<_,Option<i32>>(8)?,
                         "media_id":r.get::<_,Option<String>>(9)?,"path":r.get::<_,Option<String>>(10)?,"size":r.get::<_,i64>(4)?},
                "receiptId":r.get::<_,Option<i64>>(11)?,"receipt_size":r.get::<_,Option<i64>>(12)?,
                "bound":r.get::<_,bool>(16)?,"login":r.get::<_,i64>(17)?,"epoch":r.get::<_,Option<i64>>(18)?,
                "generation":r.get::<_,Option<i64>>(13)?,"attempt":r.get::<_,i64>(14)?,"copy":r.get::<_,Option<String>>(15)?
            }))
        })?;
    let refs = edges::References::read(c)?;
    row["refs"] = json!(row["file"].as_str().map_or(0, |p| refs.at(p).len()));
    Ok(row)
}
fn hash_file(path: &Path) -> Result<String> {
    let mut file = std::fs::File::open(path).map_err(|_| "文件不可读")?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| "文件读取失败")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
fn check_file(row: &Value, root: &Path) -> Result<()> {
    if row["state"] != "completed" || row["refs"] != 1 {
        return Err("文件仍被其他来源引用或回执缺失，不能删除");
    }
    if row["size"].as_i64().is_none() || row["receipt_size"] != row["size"] {
        return Err("回执大小与任务不一致，不能删除");
    }
    let rel = row["owner"]["path"]
        .as_str()
        .filter(|p| !p.is_empty())
        .ok_or("缺少原始文件归属，不能删除")?;
    let relative = Path::new(rel);
    if relative.is_absolute()
        || relative
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err("缺少原始文件归属，不能删除");
    }
    let base = root.canonicalize().map_err(|_| "目录不可用")?;
    if !base.is_dir() {
        return Err("目录不可用");
    }
    let path = base
        .join(relative)
        .canonicalize()
        .map_err(|_| "文件不存在")?;
    if !path.starts_with(&base) || path == base || path.to_str() != row["file"].as_str() {
        return Err("文件路径已变化");
    }
    let meta = std::fs::metadata(&path).map_err(|_| "文件不存在")?;
    if !meta.is_file() {
        return Err("文件路径已变化");
    }
    let size =
        u64::try_from(row["size"].as_i64().ok_or("文件大小无效")?).map_err(|_| "文件大小无效")?;
    if meta.len() != size {
        return Err("文件大小已变化，不能删除");
    }
    let digest = row["digest"]
        .as_str()
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("缺少原始文件摘要，不能删除")?;
    if !hash_file(&path)?.eq_ignore_ascii_case(digest) {
        return Err("文件内容已变化，不能删除");
    }
    Ok(())
}
#[cfg(test)]
fn finish(db: &Store, user: i64, root: String, row: Value, file: bool) -> Result<()> {
    commit_removal(db, user, root, row, file, || Ok(()))
}

// Hold the writer reservation on a separate connection, leaving WAL readers
// and the Store worker available while the engine checks ownership.
fn commit_removal(
    db: &Store,
    user: i64,
    root: String,
    row: Value,
    file: bool,
    cleanup: impl FnOnce() -> Result<()>,
) -> Result<()> {
    const FAILED: &str = "记录更新失败，请核对文件与数据库";
    let mut c = db
        .call(|db| {
            let path = db.path().ok_or(crate::storage::Error::UnsafeSqlite)?;
            let c = rusqlite::Connection::open_with_flags(
                path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                    | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            c.execute_batch(
                "PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;",
            )?;
            Ok(c)
        })
        .map_err(|_| FAILED)?;
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| FAILED)?;
    let id = row["id"].as_i64().ok_or(FAILED)?;
    if snapshot_in(&tx, user, &root, id).ok().as_ref() != Some(&row)
        || (file && (row["refs"] != 1 || row["generation"].is_null() || row["bound"] != true))
    {
        return Err(if file {
            "文件引用已变化，请刷新"
        } else {
            "记录已变化，请刷新"
        });
    }
    stage(&tx, user, &root, id, &row, file).map_err(|_| FAILED)?;
    if file {
        if !edges::References::read(&tx)
            .map_err(|_| FAILED)?
            .at(row["file"].as_str().ok_or(FAILED)?)
            .is_empty()
        {
            return Err("文件引用已变化，请刷新");
        }
        cleanup()?;
    }
    tx.commit().map_err(|_| FAILED)
}

fn stage(
    tx: &rusqlite::Transaction<'_>,
    user: i64,
    root: &str,
    id: i64,
    row: &Value,
    file: bool,
) -> crate::storage::Result<()> {
    let changed = if file {
        tx.execute("UPDATE tasks SET state='removed',reason='本地文件已删除' WHERE account=? AND root=? AND rowid=? AND state='completed' AND CAST(peer AS TEXT)=? AND message=? AND media=? AND bytes=?",params![user,root,id,row["peer"].as_str(),row["message"].as_i64(),row["media"].as_str(),row["size"].as_i64()])?
    } else {
        tx.execute("DELETE FROM tasks WHERE account=? AND root=? AND rowid=? AND state=? AND CAST(peer AS TEXT)=? AND message=? AND media=? AND bytes=?",params![user,root,id,row["state"].as_str(),row["peer"].as_str(),row["message"].as_i64(),row["media"].as_str(),row["size"].as_i64()])?
    };
    if changed != 1 {
        return Err(crate::storage::Error::StalePage);
    }
    if row["bound"] == true {
        let detached = tx.execute(
            "DELETE FROM receipts WHERE rowid=? AND account=? AND path=?",
            params![row["receiptId"].as_i64(), user, row["file"].as_str()],
        )?;
        if detached != 1 {
            return Err(crate::storage::Error::StalePage);
        }
        let path = row["file"]
            .as_str()
            .ok_or(crate::storage::Error::StalePage)?;
        if edges::References::read(tx)?.at(path).is_empty() {
            tx.execute(
                "DELETE FROM file_owners WHERE account=? AND path=? AND digest=?",
                params![user, path, row["digest"].as_str()],
            )?;
        }
    }
    Ok(())
}
struct Removal {
    user: i64,
    root: String,
    id: i64,
    file: bool,
}

fn remove_with<G>(
    db: &Store,
    Removal {
        user,
        root,
        id,
        file,
    }: Removal,
    confirm: impl FnOnce(String) -> bool,
    acquire: impl FnOnce() -> Result<G>,
    cleanup: impl FnOnce(&mut G, &Value, &str) -> Result<()>,
) -> Result<bool> {
    let row = snapshot(db, user, root.clone(), id)?;
    let identity = if file {
        check_file(&row, Path::new(&root))?;
        Some(crate::media::cleanup::identity(
            row["file"].as_str().ok_or("缺少路径")?,
        )?)
    } else {
        None
    };
    let prompt = if file {
        format!(
            "永久删除本地文件？不会移入回收站。\n{}\n将通过代理启动引擎核验归属，成功后移除下载记录。",
            row["file"].as_str().ok_or("缺少路径")?
        )
    } else {
        format!(
            "仅删除任务 #{id} 和对应回执？不会删除磁盘文件。\n会话 {} · 消息 {}",
            row["peer"], row["message"]
        )
    };
    if !confirm(prompt) {
        return Ok(false);
    }
    // Keep the worker or profile lock alive through the database commit.
    let mut guard = acquire()?;
    commit_removal(db, user, root.clone(), row.clone(), file, || {
        check_file(&row, Path::new(&root))?;
        if Some(crate::media::cleanup::identity(
            row["file"].as_str().ok_or("缺少路径")?,
        )?) != identity
        {
            return Err("文件身份已变化，请刷新");
        }
        cleanup(
            &mut guard,
            &row["owner"],
            row["digest"].as_str().ok_or("缺少摘要")?,
        )
    })?;
    Ok(true)
}

#[tauri::command]
pub async fn remove_completed(
    app: tauri::AppHandle,
    id: i64,
    file: bool,
    proxy: String,
) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = context(&app)?;
        let confirm = |prompt: String| {
            app.dialog()
                .message(prompt)
                .title(if file {
                    "删除文件"
                } else {
                    "仅删除记录"
                })
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show()
        };
        if file {
            remove_with(
                &db,
                Removal {
                    user,
                    root: root.clone(),
                    id,
                    file,
                },
                confirm,
                || {
                    let (worker, path, owner) = crate::links::browse::standalone(|| {
                        crate::workspace::connect(app.clone(), proxy)
                    })?;
                    if owner != user as u64 || path != Path::new(&root) {
                        return Err("目录或账号已改变");
                    }
                    Ok(worker)
                },
                reuse::cleanup,
            )
        } else {
            remove_with(
                &db,
                Removal {
                    user,
                    root,
                    id,
                    file,
                },
                confirm,
                || {
                    crate::links::browse::standalone(|| {
                        crate::profile::Profile::acquire(
                            &crate::workspace::data_dir(&app)?,
                            std::num::NonZeroU64::MIN,
                        )
                        .map_err(|_| "账号正被使用")
                    })
                },
                |_, _, _| Err("仅删除记录时不能删除文件"),
            )
        }
    })
    .await
    .map_err(|_| "删除线程异常")?
}

#[cfg(test)]
mod tests {
    mod flow;
    use super::*;

    fn setup() -> (tempfile::TempDir, Store, String) {
        let tmp = tempfile::tempdir().unwrap();
        let directory = tmp
            .path()
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let db = Store::open(&tmp.path().join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        (tmp, db, directory)
    }
    fn complete(
        db: &Store,
        directory: &str,
        root: &Path,
        (peer, message, media): (&str, i64, &str),
        name: &str,
        content: &[u8],
        owns: bool,
    ) -> (i64, String, String) {
        let file = root.join(name);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&file, content).unwrap();
        let canonical = file.canonicalize().unwrap();
        let path = canonical.to_str().unwrap().to_string();
        let digest = hash_file(&canonical).unwrap();
        db.enqueue_legacy_fixture(
            1,
            directory.into(),
            vec![json!({"peer":peer,"message_id":message,"media_id":media,"size":content.len(),"path":name})],
        )
        .unwrap();
        let job = db.claim_next(1, directory.into()).unwrap().unwrap();
        let id = job.id;
        assert!(
            db.complete_job(
                job,
                json!({"file":path,"sha256":digest,"bytes":content.len(),"reused":0,"ms":1,"owns_file":owns})
            )
            .unwrap()
        );
        (id, path, digest)
    }
    fn count(db: &Store, sql: &'static str) -> i64 {
        db.call(move |c| Ok(c.query_row(sql, [], |r| r.get(0))?))
            .unwrap()
    }

    #[test]
    fn shared_file_blocks_delete_and_owner_survives_record_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let directory = root.to_str().unwrap().to_string();
        let db = Store::open(&root.join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        let file = root.join("first.jpg");
        std::fs::write(&file, b"abc").unwrap();
        let path = file.canonicalize().unwrap();
        let digest = hash_file(&path).unwrap();
        for (peer, name) in [("-1", "first.jpg"), ("-2", "second.jpg")] {
            db.enqueue_legacy_fixture(
                1,
                directory.clone(),
                vec![
                    json!({"peer":peer,"message_id":1,"media_id":"photo:77","size":3,"path":name}),
                ],
            )
            .unwrap();
            let job = db.claim_next(1, directory.clone()).unwrap().unwrap();
            assert!(
                db.complete_job(
                    job,
                    json!({"file":path,"sha256":digest,"bytes":3,"reused":0,"ms":1,"owns_file":peer=="-1"})
                )
                .unwrap()
            );
        }
        let original = snapshot(&db, 1, directory.clone(), 1).unwrap();
        assert_eq!(original["refs"], 2);
        assert!(check_file(&original, root).is_err());
        assert!(snapshot(&db, 2, directory.clone(), 1).is_err());
        assert!(snapshot(&db, 1, "other".into(), 1).is_err());
        finish(&db, 1, directory.clone(), original.clone(), false).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"abc");
        assert!(finish(&db, 1, directory.clone(), original, false).is_err());
        let remaining = snapshot(&db, 1, directory.clone(), 2).unwrap();
        assert_eq!(remaining["owner"]["peer"], "-1");
        check_file(&remaining, root).unwrap();
        std::fs::remove_file(&file).unwrap();
        finish(&db, 1, directory.clone(), remaining, true).unwrap();
        let record = snapshot(&db, 1, directory.clone(), 2).unwrap();
        assert_eq!(record["state"], "removed");
        assert!(check_file(&record, root).is_err());
        assert_eq!(db.task_count(1).unwrap(), 1);
        assert!(db.queue_rows(1, directory.clone()).unwrap().is_empty());
        assert_eq!(
            db.enqueue(
                1,
                directory,
                vec![json!({"peer":"-2","message_id":1,"media_id":"photo:77","size":3,"path":"second.jpg"})]
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn check_file_rejects_escape_shared_receipts_and_changed_files() {
        let (tmp, _db, _directory) = setup();
        let root = tmp.path();
        let file = root.join("a.jpg");
        std::fs::write(&file, b"abc").unwrap();
        let canonical = file.canonicalize().unwrap();
        let digest = hash_file(&canonical).unwrap();
        let valid = json!({
            "state":"completed","refs":1,"size":3,"receipt_size":3,
            "file":canonical.to_str().unwrap(),"digest":digest,
            "owner":{"path":"a.jpg"}
        });
        check_file(&valid, root).unwrap();
        for (key, value, reason) in [
            ("refs", json!(2), "引用"),
            ("state", json!("removed"), "引用"),
            ("receipt_size", json!(4), "大小"),
            ("size", json!(4), "大小"),
            ("digest", json!("0".repeat(64)), "内容"),
            ("digest", json!("short"), "摘要"),
            (
                "file",
                json!(
                    root.join("other.jpg")
                        .canonicalize()
                        .unwrap_or_default()
                        .to_string_lossy()
                ),
                "路径",
            ),
        ] {
            let mut row = valid.clone();
            row[key] = value;
            let error = check_file(&row, root).unwrap_err();
            assert!(error.contains(reason), "{key}: {error}");
        }
        for path in ["", ".", "..", "../a.jpg", "sub/../../a.jpg"] {
            let mut row = valid.clone();
            row["owner"]["path"] = json!(path);
            assert!(check_file(&row, root).is_err(), "{path}");
        }
        let mut absolute = valid.clone();
        absolute["owner"]["path"] = json!(canonical.to_str().unwrap());
        assert!(check_file(&absolute, root).is_err());
        let directory = root.join("folder");
        std::fs::create_dir(&directory).unwrap();
        let mut directory_row = valid.clone();
        directory_row["owner"]["path"] = json!("folder");
        directory_row["file"] = json!(directory.canonicalize().unwrap().to_str().unwrap());
        directory_row["size"] = json!(0);
        directory_row["receipt_size"] = json!(0);
        assert!(check_file(&directory_row, root).is_err());
        std::fs::write(&file, b"xyz").unwrap();
        assert_eq!(
            check_file(&valid, root).unwrap_err(),
            "文件内容已变化，不能删除"
        );
        std::fs::write(&file, b"abcd").unwrap();
        assert_eq!(
            check_file(&valid, root).unwrap_err(),
            "文件大小已变化，不能删除"
        );
        std::fs::write(&file, b"abc").unwrap();
        check_file(&valid, root).unwrap();
        std::fs::remove_file(&file).unwrap();
        assert_eq!(check_file(&valid, root).unwrap_err(), "文件不存在");
    }

    #[test]
    fn snapshot_account_isolation_and_sharing_are_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let directory = root.to_str().unwrap().to_string();
        let db = Store::open(&root.join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.register(2, "b".repeat(64)).unwrap();
        let (first, path, digest) = complete(
            &db,
            &directory,
            root,
            ("-1", 1, "photo:77"),
            "shared.jpg",
            b"abc",
            true,
        );
        db.enqueue_legacy_fixture(
            2,
            directory.clone(),
            vec![json!({"peer":"-1","message_id":1,"media_id":"photo:77","size":3,"path":"shared.jpg"})],
        )
        .unwrap();
        let job = db.claim_next(2, directory.clone()).unwrap().unwrap();
        assert!(
            db.complete_job(
                job,
                json!({"file":path,"sha256":digest,"bytes":3,"reused":0,"ms":1,"owns_file":false})
            )
            .unwrap()
        );
        let row = snapshot(&db, 1, directory.clone(), first).unwrap();
        assert_eq!(row["refs"], 2);
        assert!(check_file(&row, root).is_err());
        assert!(snapshot(&db, 2, directory.clone(), first).is_err());
        assert!(snapshot(&db, 1, "another-root".into(), first).is_err());
        db.call(|c| {
            c.execute("DELETE FROM receipts WHERE account=2", [])?;
            Ok(())
        })
        .unwrap();
        // The other account's repairable task still holds a reference even
        // though its media identity is otherwise identical to this one.
        assert_eq!(snapshot(&db, 1, directory.clone(), first).unwrap(), row);
        finish(&db, 1, directory, row, false).unwrap();
        assert_eq!(std::fs::read(root.join("shared.jpg")).unwrap(), b"abc");
    }

    #[test]
    fn finish_failure_rolls_back_and_retry_recovers() {
        let (tmp, db, directory) = setup();
        let root = tmp.path();
        let (id, path, _) = complete(
            &db,
            &directory,
            root,
            ("-1", 1, "photo:77"),
            "first.jpg",
            b"abc",
            true,
        );
        let row = snapshot(&db, 1, directory.clone(), id).unwrap();
        db.call(|c| {
            c.execute_batch("CREATE TRIGGER reject_remove BEFORE UPDATE OF state ON tasks WHEN NEW.state='removed' BEGIN SELECT RAISE(ABORT,'test'); END;")?;
            Ok(())
        })
        .unwrap();
        assert!(finish(&db, 1, directory.clone(), row.clone(), true).is_err());
        assert_eq!(snapshot(&db, 1, directory.clone(), id).unwrap(), row);
        check_file(&row, root).unwrap();
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 1);
        assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 1);
        db.call(|c| {
            c.execute_batch("DROP TRIGGER reject_remove")?;
            Ok(())
        })
        .unwrap();
        finish(&db, 1, directory.clone(), row, true).unwrap();
        assert_eq!(
            snapshot(&db, 1, directory.clone(), id).unwrap()["state"],
            "removed"
        );
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 0);
        assert_eq!(std::fs::read(&path).unwrap(), b"abc");

        let (second, second_path, _) = complete(
            &db,
            &directory,
            root,
            ("-2", 2, "photo:78"),
            "second.jpg",
            b"xyz",
            true,
        );
        let row = snapshot(&db, 1, directory.clone(), second).unwrap();
        db.call(|c| {
            c.execute_batch("CREATE TRIGGER reject_delete BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT,'test'); END;")?;
            Ok(())
        })
        .unwrap();
        assert!(finish(&db, 1, directory.clone(), row.clone(), false).is_err());
        assert_eq!(snapshot(&db, 1, directory.clone(), second).unwrap(), row);
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 1);
        let mut stale = row.clone();
        stale["size"] = json!(99);
        assert!(finish(&db, 1, directory.clone(), stale, false).is_err());
        db.call(|c| {
            c.execute_batch("DROP TRIGGER reject_delete")?;
            Ok(())
        })
        .unwrap();
        finish(&db, 1, directory.clone(), row, false).unwrap();
        assert!(snapshot(&db, 1, directory.clone(), second).is_err());
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
        assert_eq!(std::fs::read(&second_path).unwrap(), b"xyz");
    }

    #[test]
    fn record_only_keeps_file_and_allows_fresh_enqueue() {
        let (tmp, db, directory) = setup();
        let root = tmp.path();
        let (id, path, digest) = complete(
            &db,
            &directory,
            root,
            ("-1", 1, "photo:77"),
            "keep.jpg",
            b"abc",
            true,
        );
        let row = snapshot(&db, 1, directory.clone(), id).unwrap();
        finish(&db, 1, directory.clone(), row, false).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abc");
        assert!(snapshot(&db, 1, directory.clone(), id).is_err());
        assert!(db.queue_rows(1, directory.clone()).unwrap().is_empty());
        assert_eq!(db.task_count(1).unwrap(), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 0);
        assert_eq!(
            db.enqueue(
                1,
                directory.clone(),
                vec![json!({"peer":"-1","message_id":1,"media_id":"photo:77","size":3,"path":"keep.jpg"})]
            )
            .unwrap(),
            1
        );
        let rows = db.queue_rows(1, directory.clone()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["state"], "waiting");
        assert_eq!(rows[0]["media_id"], "photo:77");
        let job = db.claim_next(1, directory).unwrap().unwrap();
        let new_file = root.join(job.row["path"].as_str().unwrap());
        assert!(!new_file.exists());
        std::fs::write(&new_file, b"abc").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abc");
        assert!(
            db.complete_job(
                job,
                json!({"file":new_file.canonicalize().unwrap(),"sha256":digest,"bytes":3,"reused":0,"ms":1,"owns_file":true})
            )
            .unwrap()
        );
    }

    #[test]
    fn cleanup_success_then_finish_failure_recovers_with_record_only() {
        let (tmp, db, directory) = setup();
        let root = tmp.path();
        let (id, path, _) = complete(
            &db,
            &directory,
            root,
            ("-1", 1, "photo:77"),
            "gone.jpg",
            b"abc",
            true,
        );
        let row = snapshot(&db, 1, directory.clone(), id).unwrap();
        std::fs::remove_file(&path).unwrap();
        db.call(|c| {
            c.execute_batch("CREATE TRIGGER reject_remove BEFORE UPDATE OF state ON tasks WHEN NEW.state='removed' BEGIN SELECT RAISE(ABORT,'test'); END;")?;
            Ok(())
        })
        .unwrap();
        assert!(finish(&db, 1, directory.clone(), row.clone(), true).is_err());
        assert_eq!(snapshot(&db, 1, directory.clone(), id).unwrap(), row);
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 1);
        db.call(|c| {
            c.execute_batch("DROP TRIGGER reject_remove")?;
            Ok(())
        })
        .unwrap();
        finish(&db, 1, directory.clone(), row, false).unwrap();
        assert!(snapshot(&db, 1, directory.clone(), id).is_err());
        assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 0);
        assert!(!path_exists(&path));
    }

    fn path_exists(path: &str) -> bool {
        std::path::Path::new(path).exists()
    }
}
