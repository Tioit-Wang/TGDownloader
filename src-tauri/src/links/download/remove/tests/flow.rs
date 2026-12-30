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

#[test]
fn cleanup_excludes_writers_and_zero_edges_survive_reopen() {
    let (tmp, db, root, id, path) = fixture();
    let file = tmp.path().join("tasks.db");
    let concurrent = rusqlite::Connection::open(&file).unwrap();
    concurrent.busy_timeout(std::time::Duration::ZERO).unwrap();
    let acquired = std::cell::Cell::new(false);
    let attempt = remove_with(
        &db,
        Removal {
            user: 1,
            root: root.clone(),
            id,
            file: true,
        },
        |_| true,
        || Ok(()),
        |_, _, _| {
            let result=concurrent.execute("INSERT INTO receipts SELECT account,'-9',message,media,path,bytes,digest,reused,elapsed_ms,finished FROM receipts",[]).unwrap_err();
            assert_eq!(
                result.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            acquired.set(true);
            Err("fixture abort")
        },
    );
    assert_eq!(attempt, Err("fixture abort"));
    assert!(acquired.get());
    assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 1);
    assert_eq!(
        remove_with(
            &db,
            Removal {
                user: 1,
                root: root.clone(),
                id,
                file: false
            },
            |_| true,
            || Ok(()),
            never_clean
        ),
        Ok(true)
    );
    drop(concurrent);
    drop(db);
    let db = Store::open(&file).unwrap();
    assert!(db.queue_rows(1, root).unwrap().is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM receipts"), 0);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM sharing_entities WHERE generation>1"
        ),
        1
    );
    assert_eq!(fs::read(path).unwrap(), b"abc");
    println!(
        "FIXTURE A4 cleanup writer busy; aborted cleanup 1 edge, record-only then reopen 0 edges, 1 entity, 3 bytes"
    );
}

#[test]
fn concurrent_groups_share_one_entity_then_detach_independently() {
    use crate::storage::catalog::{FileKey, Key, Kind, Page, Resource, Source, Span};
    use std::sync::Barrier;
    let (tmp, db, root, id, path) = fixture();
    db.catalog_select_root(1, tmp.path()).unwrap();
    let other = Store::open(&tmp.path().join("tasks.db")).unwrap();
    let key = FileKey {
        key: Key {
            message: 1,
            item: 0,
        },
        version: "v1".into(),
        source: "photo:77".into(),
    };
    let prepare = |peer: i64| {
        let ticket = db.catalog_ticket(1, peer).unwrap();
        let ticket = db
            .catalog_commit(
                ticket,
                Page {
                    account: 1,
                    peer,
                    cursor: None,
                    scanned: Span { lo: 1, hi: 1 },
                    resources: vec![Resource {
                        key: key.key,
                        published: 1,
                        kind: Kind::Image,
                        title: "fixture".into(),
                        origin: peer.to_string(),
                        version: key.version.clone(),
                        sources: vec![Source {
                            source: key.source.clone(),
                            quality: "original".into(),
                        }],
                    }],
                },
            )
            .unwrap();
        let item = json!({"peer":peer.to_string(),"message_id":1,"media_id":"photo:77","size":3,"path":format!("{peer}.jpg")});
        db.enqueue_legacy_fixture(1, root.clone(), vec![item])
            .unwrap();
        (ticket, db.claim_next(1, root.clone()).unwrap().unwrap())
    };
    let (a, first) = prepare(-2);
    let (b, second) = prepare(-3);
    let first_id = first.id;
    let second_id = second.id;
    let generation = count(&db, "SELECT generation FROM sharing_entities");
    let receipt = json!({"file":path,"bytes":3,"reused":3,"ms":1,"sha256":hash_file(Path::new(&path)).unwrap(),"sharing_generation":generation});
    let barrier = Barrier::new(2);
    std::thread::scope(|scope| {
        let task = scope.spawn(|| {
            barrier.wait();
            db.complete_job(first, receipt.clone())
        });
        barrier.wait();
        assert!(other.complete_job(second, receipt.clone()).unwrap());
        assert!(task.join().unwrap().unwrap());
    });
    assert_eq!(count(&db, "SELECT count(*) FROM sharing_entities"), 1);
    assert_eq!(count(&db, "SELECT count(*) FROM sharing_bindings"), 2);
    assert_eq!(snapshot(&db, 1, root.clone(), id).unwrap()["refs"], 3);
    assert_eq!(db.catalog_local_id(a, key.clone()).unwrap(), Some(first_id));
    assert_eq!(
        db.catalog_local_id(b, key.clone()).unwrap(),
        Some(second_id)
    );
    db.call(|c| {
        c.execute("UPDATE tasks SET favorite=1 WHERE peer=-3", [])?;
        Ok(())
    })
    .unwrap();
    for removed in [id, first_id] {
        assert_eq!(
            remove_with(
                &db,
                Removal {
                    user: 1,
                    root: root.clone(),
                    id: removed,
                    file: false
                },
                |_| true,
                || Ok(()),
                never_clean
            ),
            Ok(true)
        );
    }
    let last = snapshot(&db, 1, root, second_id).unwrap();
    assert_eq!(last["refs"], 1);
    assert_eq!(last["owner"]["peer"], "-1");
    assert_eq!(count(&db, "SELECT favorite FROM tasks WHERE peer=-3"), 1);
    assert_eq!(db.catalog_local_id(a, key.clone()).unwrap(), None);
    assert_eq!(
        db.catalog_local_id(b, key.clone()).unwrap(),
        Some(second_id)
    );
    let mut bytes = Vec::new();
    db.catalog_open_local(b, key)
        .unwrap()
        .unwrap()
        .read_to_end(&mut bytes)
        .unwrap();
    assert_eq!(bytes, b"abc");
    println!(
        "FIXTURE A2 E1 <- seed then concurrent G2+G3: refs 1->3->2->1; G3 favorite=1 catalog playback=3 bytes"
    );
}
