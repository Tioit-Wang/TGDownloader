use super::*;
use std::fs;
use std::sync::Barrier;

fn row() -> Value {
    json!({"peer":"-7","message_id":9,"media_id":"document:12","size":3,
           "layout":"{group}/{file}","path":"-7/9_document_12.mp4"})
}

fn enqueue(db: &Store, account: i64, root: &str, value: Value) -> Job {
    assert_eq!(db.enqueue(account, root.into(), vec![value]).unwrap(), 1);
    db.claim_next(account, root.into()).unwrap().unwrap()
}

#[test]
fn simultaneous_accounts_and_duplicate_requests() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("tasks.db");
    let db = Store::open(&db_path).unwrap();
    let other = Store::open(&db_path).unwrap();
    let root = dir.path().to_str().unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.register(2, "b".repeat(64)).unwrap();
    let gate = Barrier::new(4);
    std::thread::scope(|s| {
        let requests = [(&db, 1), (&other, 2), (&db, 2), (&other, 1)].map(|(store, account)| {
            let gate = &gate;
            s.spawn(move || {
                gate.wait();
                store.enqueue(account, root.into(), vec![row()]).unwrap()
            })
        });
        assert_eq!(
            requests
                .into_iter()
                .map(|r| r.join().unwrap())
                .sum::<usize>(),
            2
        );
    });
    let first = db.claim_next(1, root.into()).unwrap().unwrap();
    let second = other.claim_next(2, root.into()).unwrap().unwrap();
    assert_ne!(first.row["path"], second.row["path"]);
    assert_ne!(first.row["path"], row()["path"]);
    assert_ne!(second.row["path"], row()["path"]);
}

#[test]
fn occupied_same_size_never_reused_on_requeue() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let root = dir.path().to_str().unwrap();
    let first = enqueue(&db, 1, root, row());
    let file = dir.path().join(first.row["path"].as_str().unwrap());
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"old").unwrap();
    assert!(db.control(1, first.id, Control::Cancel).unwrap());
    let again = enqueue(&db, 1, root, row());
    assert_ne!(first.row["path"], again.row["path"]);
    assert_eq!(first.id, again.id);
    assert!(first.attempt < again.attempt);
    assert!(
        !db.complete_job(first, json!({"file":"old","bytes":3}))
            .unwrap()
    );
    assert_eq!(fs::read(file).unwrap(), b"old");
    assert!(db.active(&again).unwrap());
}

#[test]
fn identity_uses_selected_source_and_rejects_unsupported_items() {
    let mut value = row();
    let expected = allocated_path(1, &value, 0).unwrap();
    assert!(expected.starts_with("-7/9_document_12-"));
    assert!(expected.ends_with("-00.mp4"));
    value["catalog"] = json!({"item":0, "version":"document:11"});
    value["title"] = json!("different");
    value["width"] = json!(720);
    value["path_account"] = json!(2);
    value["path_slot"] = json!(43);
    assert_eq!(allocated_path(1, &value, 0).unwrap(), expected);
    assert_ne!(allocated_path(2, &value, 0).unwrap(), expected);
    for (field, changed) in [
        ("peer", json!("-8")),
        ("message_id", json!(8)),
        ("media_id", json!("document:11")),
    ] {
        let mut other = value.clone();
        other[field] = changed;
        assert_ne!(allocated_path(1, &other, 0).unwrap(), expected);
    }
    value["catalog"]["item"] = json!(1);
    assert!(allocated_path(1, &value, 0).is_err());
}

#[test]
fn task_and_directory_conflicts_persist_and_exhaustion_rolls_back_batch() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("tasks.db");
    let db = Store::open(&db_path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.register(2, "b".repeat(64)).unwrap();
    let root = dir.path().to_str().unwrap();
    let slot = |n| allocated_path(1, &row(), n).unwrap();
    let mut old = row();
    old["path"] = json!(slot(0).to_ascii_uppercase());
    db.enqueue_legacy_fixture(2, root.into(), vec![old])
        .unwrap();
    fs::create_dir_all(dir.path().join(slot(1))).unwrap();
    db.enqueue(1, root.into(), vec![row()]).unwrap();
    drop(db);
    let db = Store::open(&db_path).unwrap();
    let first = db.claim_next(1, root.into()).unwrap().unwrap();
    assert_eq!(first.row["path"], slot(2));
    assert_eq!(first.row["path_slot"], 2);
    assert!(db.control(1, first.id, Control::Cancel).unwrap());
    for n in 2..=u8::MAX {
        fs::write(dir.path().join(slot(n)), b"old").unwrap();
    }
    let mut other = row();
    other["message_id"] = json!(10);
    assert!(db.enqueue(1, root.into(), vec![other, row()]).is_err());
    assert!(db.queue_rows(1, root.into()).unwrap().is_empty());
    assert_eq!(db.queue_rows(2, root.into()).unwrap().len(), 1);
    assert_eq!(fs::read(dir.path().join(slot(255))).unwrap(), b"old");
}

#[test]
fn reject_escape_and_invalid_ancestors_before_probing() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("blocked"), b"abc").unwrap();
    for path in [
        "../x",
        "a//b",
        "./x",
        "a/./x",
        "a/b/..",
        "C:/x",
        "x:y",
        "a\\b",
        "/abs",
        "a\0b",
        ".tdl-cache/x",
        "blocked/x",
    ] {
        assert!(occupied(dir.path(), path).is_err(), "{path:?}");
    }
    let mut long = row();
    long["path"] = json!(format!("{}.mp4", "a".repeat(100)));
    assert!(allocated_path(1, &long, 0).is_err());
}
