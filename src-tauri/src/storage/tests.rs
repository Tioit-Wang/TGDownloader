use super::*;
fn stream(account: i64) -> Stream {
    Stream {
        account,
        peer: -123,
        scope: "all".into(),
        incremental: false,
    }
}
fn item(message: i32) -> Item {
    Item {
        message,
        media: "photo:1".into(),
        bytes: 100,
    }
}
#[test]
fn fresh_upgrade_rollback_and_future_guard() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    println!("SQLite {}", rusqlite::version());
    let mut db = Connection::open(&path).unwrap();
    migrate(&mut db, &MIGRATIONS[..1]).unwrap();
    db.execute("INSERT INTO accounts VALUES(1,?)", ["a".repeat(64)])
        .unwrap();
    let mut steps = MIGRATIONS.to_vec();
    steps.push("DROP TABLE absent;");
    assert!(matches!(migrate(&mut db, &steps), Err(Error::Sql(_))));
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name='tasks'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    drop(db);
    let mut db = connect(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM accounts", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(matches!(
        migrate(&mut db, &MIGRATIONS[..1]),
        Err(Error::FutureSchema)
    ));
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        MIGRATIONS.len() as i64
    );
}
#[test]
fn upgrade_preserves_old_download_intent() {
    let mut db = Connection::open_in_memory().unwrap();
    migrate(&mut db, &MIGRATIONS[..MIGRATIONS.len() - 2]).unwrap();
    db.execute("INSERT INTO accounts VALUES(1,?)", ["a".repeat(64)])
        .unwrap();
    for (message, state, resume) in [
        (1, "waiting", 0),
        (2, "waiting", 1),
        (3, "completed", 0),
        (4, "failed", 0),
    ] {
        db.execute("INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative,write_authorized,origin,resume_space)
                    VALUES(1,-7,?1,'photo:1',3,?2,'root',?3,1,'manual',?4)",
                   rusqlite::params![message,state,format!("-7/{message}.jpg"),resume]).unwrap();
    }
    migrate(&mut db, MIGRATIONS).unwrap();
    let states: String = db
        .query_row(
            "SELECT group_concat(state,',') FROM (SELECT state FROM tasks ORDER BY message)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(states, "paused,waiting,completed,failed");
}
#[test]
fn account_lane_and_atomic_page() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let store = Store::open(&path).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    store.register(2, "b".repeat(64)).unwrap();
    assert!(matches!(
        store.register(1, "b".repeat(64)),
        Err(Error::WrongAccount)
    ));
    assert_eq!(
        store
            .commit_page(stream(1), None, 10, vec![item(1), item(1)])
            .unwrap(),
        1
    );
    assert!(
        store
            .commit_page(stream(1), Some(10), 20, vec![item(2), item(-1)])
            .is_err()
    );
    assert_eq!(store.task_count(1).unwrap(), 1);
    assert_eq!(store.task_count(2).unwrap(), 0);
    assert_eq!(store.position(stream(1)).unwrap(), Some(10));
    assert_eq!(store.position(stream(2)).unwrap(), None);
    assert_eq!(
        store
            .position(Stream {
                incremental: true,
                ..stream(1)
            })
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .commit_page(stream(2), None, 15, vec![item(1)])
            .unwrap(),
        1
    );
    assert!(
        store
            .commit_page(stream(3), None, 1, vec![item(3)])
            .is_err()
    );
    drop(store);
    let reopened = Store::open(&path).unwrap();
    assert_eq!(reopened.position(stream(2)).unwrap(), Some(15));
    assert_eq!(reopened.task_count(1).unwrap(), 1);
}
#[test]
fn competing_pages_commit_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("test.db")).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    thread::scope(|scope| {
        let jobs: Vec<_> = (1..=16)
            .map(|id| {
                let s = &store;
                scope.spawn(move || s.commit_page(stream(1), None, id, vec![item(id as i32)]))
            })
            .collect();
        let mut wins = 0;
        for job in jobs {
            match job.join().unwrap() {
                Ok(1) => wins += 1,
                Err(Error::StalePage) => (),
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(wins, 1);
    });
    assert_eq!(store.task_count(1).unwrap(), 1);
}
#[test]
fn wal_after_process_exit() {
    const KEY: &str = "TGD_WAL_TEST_CHILD";
    if std::env::var_os(KEY).is_some() {
        let path = std::env::current_dir().unwrap().join("recovery.db");
        std::fs::File::create_new(&path).unwrap();
        let store = Store::open(&path).unwrap();
        store.register(1, "a".repeat(64)).unwrap();
        store
            .commit_page(stream(1), None, 42, vec![item(42)])
            .unwrap();
        store
            .call(|db| {
                db.execute_batch("BEGIN IMMEDIATE; DELETE FROM tasks; DELETE FROM scans;")?;
                Ok(())
            })
            .unwrap();
        std::process::exit(42);
    }
    let dir = tempfile::tempdir().unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "storage::tests::wal_after_process_exit"])
        .current_dir(dir.path())
        .env(KEY, "1")
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(42));
    assert!(dir.path().join("recovery.db-wal").exists());
    let store = Store::open(&dir.path().join("recovery.db")).unwrap();
    assert_eq!(store.task_count(1).unwrap(), 1);
    assert_eq!(store.position(stream(1)).unwrap(), Some(42));
    assert_eq!(
        store
            .call(|db| Ok(db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))?))
            .unwrap(),
        "ok"
    );
}
