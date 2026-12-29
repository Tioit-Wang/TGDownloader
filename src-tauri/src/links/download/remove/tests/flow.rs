use super::*;
use std::fs;

fn fixture() -> (tempfile::TempDir, Store, String, i64, String) {
    let (tmp, db, root) = setup();
    let (id, path, _) = complete(
        &db,
        &root,
        tmp.path(),
        ("-1", 1, "photo:77"),
        "a.jpg",
        b"abc",
        true,
    );
    (tmp, db, root, id, path)
}

fn never_clean(_: &mut (), _: &Value, _: &str) -> Result<()> {
    panic!("unexpected cleanup")
}

#[test]
fn cancel_both_modes_before_acquiring_lock_or_worker() {
    let (_tmp, db, root, id, path) = fixture();
    let before = snapshot(&db, 1, root.clone(), id).unwrap();
    for file in [false, true] {
        let result = remove_with(
            &db,
            Removal {
                user: 1,
                root: root.clone(),
                id,
                file,
            },
            |prompt| {
                assert!(prompt.contains(if file { &path } else { "仅删除任务" }));
                false
            },
            || panic!("unexpected acquire"),
            never_clean,
        );
        assert_eq!(result, Ok(false));
        assert_eq!(snapshot(&db, 1, root.clone(), id).unwrap(), before);
        assert_eq!(fs::read(&path).unwrap(), b"abc");
    }
}

#[test]
fn record_only_preserves_other_path_receipt_for_same_media() {
    let (tmp, db, root, id, path) = fixture();
    let other = tmp.path().join("copy.jpg");
    fs::copy(&path, &other).unwrap();
    let copy = other.canonicalize().unwrap().to_str().unwrap().to_owned();
    db.call(move |c| {
        c.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) SELECT account,peer,message,media,?,bytes,digest,reused,elapsed_ms FROM receipts", [copy])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        remove_with(
            &db,
            Removal {
                user: 1,
                root,
                id,
                file: false
            },
            |_| true,
            || Ok(()),
            never_clean
        ),
        Ok(true)
    );
    assert_eq!(db.task_count(1).unwrap(), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 0);
    let remaining = db
        .call(|c| Ok(c.query_row("SELECT path FROM receipts", [], |r| r.get::<_, String>(0))?))
        .unwrap();
    assert_eq!(Path::new(&remaining), other.canonicalize().unwrap());
    assert_eq!(fs::read(path).unwrap(), b"abc");
    assert_eq!(fs::read(other).unwrap(), b"abc");
}

#[test]
fn file_cleanup_precedes_commit_and_failure_is_retryable() {
    let (tmp, db, root, id, path) = fixture();
    let before = snapshot(&db, 1, root.clone(), id).unwrap();
    assert_eq!(
        remove_with(
            &db,
            Removal {
                user: 1,
                root: root.clone(),
                id,
                file: true
            },
            |_| true,
            || Ok(()),
            |_, _, _| Err("拒绝清理")
        ),
        Err("拒绝清理")
    );
    assert_eq!(snapshot(&db, 1, root.clone(), id).unwrap(), before);
    assert_eq!(fs::read(&path).unwrap(), b"abc");
    let result = remove_with(
        &db,
        Removal {
            user: 1,
            root: root.clone(),
            id,
            file: true,
        },
        |_| true,
        || Ok(tmp.path()),
        |base, owner, digest| {
            assert_eq!(
                owner,
                &json!({"peer":"-1","message_id":1,"media_id":"photo:77","size":3,"path":"a.jpg"})
            );
            let target = base.join(owner["path"].as_str().unwrap());
            assert_eq!(hash_file(&target).unwrap(), digest);
            assert_eq!(snapshot(&db, 1, root.clone(), id).unwrap(), before);
            fs::remove_file(target).unwrap();
            Ok(())
        },
    );
    assert_eq!(result, Ok(true));
    assert!(!Path::new(&path).try_exists().unwrap());
    assert_eq!(
        snapshot(&db, 1, root.clone(), id).unwrap()["state"],
        "removed"
    );
    assert!(db.queue_rows(1, root).unwrap().is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM file_owners"), 0);
}

#[test]
fn changed_content_after_confirmation_blocks_cleanup() {
    let (_tmp, db, root, id, path) = fixture();
    let before = snapshot(&db, 1, root.clone(), id).unwrap();
    let result = remove_with(
        &db,
        Removal {
            user: 1,
            root: root.clone(),
            id,
            file: true,
        },
        |_| true,
        || {
            fs::write(&path, b"xyz").unwrap();
            Ok(())
        },
        never_clean,
    );
    assert_eq!(result, Err("文件内容已变化，不能删除"));
    assert_eq!(snapshot(&db, 1, root, id).unwrap(), before);
    assert_eq!(fs::read(path).unwrap(), b"xyz");
}

#[test]
fn new_reference_during_confirmation_and_existing_share_block_cleanup() {
    let (tmp, db, root, id, path) = fixture();
    let result = remove_with(
        &db,
        Removal {
            user: 1,
            root: root.clone(),
            id,
            file: true,
        },
        |_| {
            complete(
                &db,
                &root,
                tmp.path(),
                ("-2", 2, "photo:77"),
                "a.jpg",
                b"abc",
                false,
            );
            true
        },
        || Ok(()),
        never_clean,
    );
    assert_eq!(result, Err("文件引用已变化，请刷新"));
    let result = remove_with(
        &db,
        Removal {
            user: 1,
            root: root.clone(),
            id,
            file: true,
        },
        |_| panic!("unexpected confirmation"),
        || panic!("unexpected acquire"),
        never_clean,
    );
    assert_eq!(result, Err("文件仍被其他来源引用或回执缺失，不能删除"));
    let row = snapshot(&db, 1, root, id).unwrap();
    assert_eq!(row["refs"], 2);
    assert_eq!(row["state"], "completed");
    assert_eq!(row["owner"]["peer"], "-1");
    assert_eq!(fs::read(path).unwrap(), b"abc");
}

#[test]
fn missing_shared_receipt_still_blocks_delete_by_path_or_copy() {
    let (tmp, db, root, id, path) = fixture();
    let shared = complete(
        &db,
        &root,
        tmp.path(),
        ("-2", 2, "photo:77"),
        "a.jpg",
        b"abc",
        false,
    )
    .0;
    db.call(|c| {
        c.execute("DELETE FROM receipts WHERE peer='-2'", [])?;
        Ok(())
    })
    .unwrap();
    let missing = snapshot(&db, 1, root.clone(), shared).unwrap();
    assert!(missing["file"].is_null());
    assert!(check_file(&missing, tmp.path()).is_err());
    for sql in [
        "UPDATE tasks SET receipt_path=NULL WHERE peer=-2",
        "UPDATE tasks SET receipt_path=upper(json_extract(receipt_copy,'$[0]')),receipt_copy='broken' WHERE peer=-2",
    ] {
        db.call(move |c| {
            c.execute(sql, [])?;
            Ok(())
        })
        .unwrap();
        let row = snapshot(&db, 1, root.clone(), id).unwrap();
        assert_eq!(row["refs"], 2);
        assert_eq!(
            remove_with(
                &db,
                Removal {
                    user: 1,
                    root: root.clone(),
                    id,
                    file: true
                },
                |_| panic!("unexpected confirmation"),
                || panic!("unexpected acquire"),
                never_clean
            ),
            Err("文件仍被其他来源引用或回执缺失，不能删除")
        );
    }
    assert_eq!(fs::read(path).unwrap(), b"abc");
    assert_eq!(
        remove_with(
            &db,
            Removal {
                user: 1,
                root: root.clone(),
                id: shared,
                file: false
            },
            |_| true,
            || Ok(()),
            never_clean
        ),
        Ok(true)
    );
    check_file(&snapshot(&db, 1, root, id).unwrap(), tmp.path()).unwrap();
}
