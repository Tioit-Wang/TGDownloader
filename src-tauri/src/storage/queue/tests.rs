use super::*;
fn item(n: i64) -> Value {
    json!({"peer":"-7","message_id":n,"media_id":"photo:1","size":3,"path":format!("-7/{n}.jpg")})
}
fn receipt() -> Value {
    json!({"file":"test.jpg","bytes":3,"sha256":"a".repeat(64),"reused":0,"ms":42})
}
fn setup() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    (dir, db)
}
fn next(db: &Store) -> Job {
    db.claim_next(1, "root".into()).unwrap().unwrap()
}
#[test]
fn automatic_download_respects_pause_retry_and_presentation() {
    let (_dir, db) = setup();
    let mut row = item(1);
    row["title"] = json!("演示群");
    row["poster"] = json!("/9j/AAAA");
    assert_eq!(db.enqueue(1, "root".into(), vec![row]).unwrap(), 1);
    let list = db.queue_rows(1, "root".into()).unwrap();
    assert_eq!(list[0]["groupTitle"], "演示群");
    assert_eq!(list[0]["poster"], "/9j/AAAA");
    let id = list[0]["id"].as_i64().unwrap();
    assert!(db.download_rows(1, "root".into(), vec![id]).unwrap()[0]["poster"].is_null());
    let claim = || db.claim_permitted(1, "root".into(), true, false).unwrap();
    assert!(db.control(1, id, Control::Pause).unwrap());
    assert!(claim().is_none());
    assert!(db.control(1, id, Control::Resume).unwrap());
    let first = claim().unwrap();
    assert!(db.start_transfer(&first).unwrap());
    assert!(db.stop_job(first, Stop::Failed("模拟失败".into())).unwrap());
    assert!(claim().is_none());
    assert!(db.control(1, id, Control::Retry).unwrap());
    let retry = claim().unwrap();
    assert!(db.start_transfer(&retry).unwrap());
    assert!(db.complete_job(retry, receipt()).unwrap());
    assert!(claim().is_none());
    assert_eq!(
        db.queue_rows(1, "root".into()).unwrap()[0]["state"],
        "completed"
    );
}
#[test]
fn large_queue_keeps_completed_rows_and_controls_entire_selection() {
    let (_dir, db) = setup();
    let root = String::from("root");
    db.enqueue(1, root.clone(), vec![item(1)]).unwrap();
    let first = next(&db);
    assert!(db.complete_job(first, receipt()).unwrap());
    for start in [2, 502, 1002] {
        let rows = (start..(start + 500).min(1003)).map(item).collect();
        db.enqueue(1, root.clone(), rows).unwrap();
    }
    let rows = db.queue_rows(1, root.clone()).unwrap();
    assert_eq!(rows.len(), 1002);
    assert_eq!(rows.last().unwrap()["state"], "completed");
    let ids = rows.iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert_eq!(
        db.control_many(1, root.clone(), ids, Control::Cancel)
            .unwrap(),
        1001
    );
    let remaining = db.queue_rows(1, root).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["state"], "completed");
}

#[test]
fn network_backoff_and_interrupted_retry_survive_reopen() {
    let (dir, db) = setup();
    let path = dir.path().join("queue.db");
    db.enqueue(1, "root".into(), vec![item(1)]).unwrap();
    let job = next(&db);
    let id = job.id;
    assert!(db.stop_job(job, Stop::Cooldown(4_000_000_000)).unwrap());
    drop(db);
    let db = Store::open(&path).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 0);
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    db.call(|db| {
        assert_eq!(
            db.execute(
                "UPDATE tasks SET available=unixepoch()-1 WHERE state='cooldown'",
                []
            )?,
            1
        );
        Ok(())
    })
    .unwrap();
    let retry = next(&db);
    assert_eq!((retry.id, retry.attempt), (id, 2));
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    drop(db);
    let db = Store::open(&path).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 1);
    assert_eq!(db.task_count(1).unwrap(), 1);
    assert!(!db.active(&retry).unwrap());
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    assert!(db.control(1, id, Control::Resume).unwrap());
    assert_eq!(next(&db).id, id);
}
#[test]
fn platform_wait_survives_cancel_restart_and_folder_change() {
    let (dir, db) = setup();
    db.enqueue(1, "root".into(), vec![item(1)]).unwrap();
    db.enqueue(1, "other".into(), vec![item(2)]).unwrap();
    let job = next(&db);
    db.platform_wait(&job, 300).unwrap();
    assert!(!db.active(&job).unwrap());
    assert_eq!(
        db.queue_rows(1, "root".into()).unwrap()[0]["state"],
        "cooldown"
    );
    assert!(db.control(1, job.id, Control::Cancel).unwrap());
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    assert!(db.cooling(1).unwrap());
    assert!(!db.cooling(2).unwrap());
    assert!(db.claim_next(1, "other".into()).unwrap().is_none());
    db.call(|db| {
        db.execute("UPDATE platform_wait SET until_time=unixepoch()-1", [])?;
        Ok(())
    })
    .unwrap();
    assert!(db.claim_next(1, "other".into()).unwrap().is_some());
}
#[test]
fn late_platform_wait_preserves_tombstones_and_longest_account_deadline() {
    let (dir, db) = setup();
    db.register(2, "b".repeat(64)).unwrap();
    db.enqueue(1, "root".into(), vec![item(1), item(2)])
        .unwrap();
    db.enqueue(2, "root".into(), vec![item(1)]).unwrap();
    let cancelled = next(&db);
    let paused = next(&db);
    assert!(db.control(1, cancelled.id, Control::Cancel).unwrap());
    assert!(db.control(1, paused.id, Control::Pause).unwrap());
    let before = db.queue_rows(1, "root".into()).unwrap();
    let until = |db: &Store| -> i64 {
        db.call(|c| {
            Ok(c.query_row(
                "SELECT until_time FROM platform_wait WHERE account=1",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap()
    };
    db.scan_wait(1, 30).unwrap();
    let prior = until(&db);
    db.platform_wait(&cancelled, 300).unwrap();
    let longest = until(&db);
    assert!(longest > prior);
    db.platform_wait(&paused, 60).unwrap();
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    assert_eq!(until(&db), longest);
    assert_eq!(db.queue_rows(1, "root".into()).unwrap(), before);
    assert!(db.control(1, paused.id, Control::Resume).unwrap());
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    assert!(db.claim_next(2, "root".into()).unwrap().is_some());
}
#[test]
fn batch_controls_respect_root_state_and_unique_ids() {
    let (_dir, db) = setup();
    db.enqueue(1, "root".into(), (1..=4).map(item).collect())
        .unwrap();
    db.enqueue(1, "other".into(), vec![item(5)]).unwrap();
    let done = next(&db);
    assert!(db.complete_job(done, receipt()).unwrap());
    let ids = vec![1, 2, 2, 3, 5];
    let batch = |op| db.control_many(1, "root".into(), ids.clone(), op).unwrap();
    assert_eq!(batch(Control::Pause), 2);
    assert_eq!(batch(Control::Pause), 0);
    assert_eq!(batch(Control::Resume), 2);
    assert_eq!(batch(Control::Raise), 2);
    for n in 2..=3 {
        let job = next(&db);
        assert_eq!(job.id, n);
        db.stop_job(job, Stop::Failed("error".into())).unwrap();
    }
    assert_eq!(batch(Control::Retry), 2);
    assert_eq!(batch(Control::Cancel), 2);
    assert_eq!(next(&db).id, 4);
    assert_eq!(
        db.queue_rows(1, "other".into()).unwrap()[0]["state"],
        "waiting"
    );
}
#[test]
fn dedup_recovery_and_stale_attempt() {
    let (dir, db) = setup();
    assert_eq!(
        db.enqueue(1, "root".into(), vec![item(1), item(1)])
            .unwrap(),
        1
    );
    assert_eq!(db.enqueue(1, "other".into(), vec![item(1)]).unwrap(), 0);
    assert!(db.claim_next(1, "other".into()).unwrap().is_none());
    let old = next(&db);
    assert!(!db.control(2, old.id, Control::Cancel).unwrap());
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 1);
    assert!(db.control(1, old.id, Control::Resume).unwrap());
    let new = next(&db);
    assert!(!db.complete_job(old, receipt()).unwrap());
    assert!(db.complete_job(new.clone(), json!({"bytes":3})).is_err());
    assert!(db.complete_job(new.clone(), receipt()).unwrap());
    assert!(!db.complete_job(new, receipt()).unwrap());
}
#[test]
fn cooldown_priority_skip_failure_retry() {
    let (dir, db) = setup();
    db.enqueue(1, "root".into(), vec![item(1), item(2)])
        .unwrap();
    let rows = db.queue_rows(1, "root".into()).unwrap();
    let id = rows[0]["id"].as_i64().unwrap();
    assert!(db.control(1, id, Control::Raise).unwrap());
    let job = next(&db);
    assert_eq!(job.id, id);
    assert!(db.stop_job(job, Stop::Cooldown(4_000_000_000)).unwrap());
    assert!(db.control(1, id, Control::Pause).unwrap());
    assert!(db.control(1, id, Control::Resume).unwrap());
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    let job = next(&db);
    assert_ne!(job.id, id);
    let retry = job.id;
    assert!(db.stop_job(job, Stop::Failed("network".into())).unwrap());
    assert!(db.control(1, retry, Control::Retry).unwrap());
    let skipped = next(&db);
    assert!(
        db.stop_job(skipped.clone(), Stop::Skipped("protected".into()))
            .unwrap()
    );
    assert!(db.control(1, skipped.id, Control::Retry).unwrap());
    let retried = next(&db);
    assert_eq!(retried.id, skipped.id);
    assert!(
        db.stop_job(retried, Stop::Skipped("still protected".into()))
            .unwrap()
    );
    assert!(db.control(1, skipped.id, Control::Cancel).unwrap());
    assert!(!db.control(1, skipped.id, Control::Cancel).unwrap());
    assert!(
        !db.queue_rows(1, "root".into())
            .unwrap()
            .iter()
            .any(|row| row["id"] == skipped.id)
    );
}
#[test]
fn cancel_hides_row_survives_restart_and_reenqueue_rejects_stale_lease() {
    let (dir, db) = setup();
    db.enqueue(1, "root".into(), vec![item(1)]).unwrap();
    let old = next(&db);
    assert!(db.control(1, old.id, Control::Cancel).unwrap());
    assert!(!db.control(1, old.id, Control::Cancel).unwrap());
    assert!(!db.control(1, old.id, Control::Resume).unwrap());
    assert!(!db.control(1, old.id, Control::Retry).unwrap());
    assert!(!db.control(1, old.id, Control::Raise).unwrap());
    assert!(!db.active(&old).unwrap());
    assert!(db.queue_rows(1, "root".into()).unwrap().is_empty());
    let old_id = old.id;
    assert_eq!(
        db.call(move |c| Ok(c.query_row(
            "SELECT state FROM tasks WHERE rowid=?",
            [old_id],
            |r| r.get::<_, String>(0)
        )?))
        .unwrap(),
        "cancelled"
    );
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    assert_eq!(db.recover_queue(1).unwrap(), 0);
    assert!(db.queue_rows(1, "root".into()).unwrap().is_empty());
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    assert_eq!(db.enqueue(1, "root".into(), vec![item(1)]).unwrap(), 1);
    let rows = db.queue_rows(1, "root".into()).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["state"], "waiting");
    assert_eq!(rows[0]["media_id"], "photo:1");
    assert_eq!(rows[0]["id"], old.id);
    let new = next(&db);
    assert_eq!(new.id, old.id);
    assert_eq!(new.attempt, old.attempt + 1);
    assert!(db.active(&new).unwrap());
    assert!(!db.active(&old).unwrap());
    assert!(!db.complete_job(old.clone(), receipt()).unwrap());
    assert!(
        !db.stop_job(old.clone(), Stop::Failed("late".into()))
            .unwrap()
    );
    assert_eq!(db.network_failure(&old).unwrap(), Backoff::Stopped);
    db.defer(&old).unwrap();
    assert!(db.active(&new).unwrap());
    db.platform_wait(&old, 300).unwrap();
    assert!(db.cooling(1).unwrap());
    assert!(!db.cooling(2).unwrap());
    let row = &db.queue_rows(1, "root".into()).unwrap()[0];
    assert_eq!(row["state"], "downloading");
    assert_eq!(row["attempt"], new.attempt);
    assert!(db.complete_job(new.clone(), receipt()).unwrap());
    assert!(!db.complete_job(new, receipt()).unwrap());
    let rows = db.queue_rows(1, "root".into()).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["state"], "completed");
}
#[test]
fn waiting_cancel_and_removed_tombstones_are_hidden_and_reenqueueable() {
    let (dir, db) = setup();
    db.enqueue(1, "root".into(), vec![item(1), item(2)])
        .unwrap();
    assert!(db.control(1, 1, Control::Cancel).unwrap());
    let done = next(&db);
    assert_eq!(done.id, 2);
    assert!(db.complete_job(done, receipt()).unwrap());
    db.call(|c| {
        c.execute(
            "UPDATE tasks SET state='removed',reason='本地文件已删除' WHERE rowid=2",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(db.queue_rows(1, "root".into()).unwrap().is_empty());
    drop(db);
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    assert!(db.queue_rows(1, "root".into()).unwrap().is_empty());
    assert_eq!(db.enqueue(1, "root".into(), vec![item(1)]).unwrap(), 1);
    assert_eq!(db.enqueue(1, "root".into(), vec![item(2)]).unwrap(), 1);
    let rows = db.queue_rows(1, "root".into()).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r["state"] == "waiting"));
    let rows = db.queue_rows(1, "root".into()).unwrap();
    let canceled_wait = rows.iter().find(|r| r["id"] == 1).unwrap();
    assert_eq!(canceled_wait["attempt"], 0);
    assert!(db.claim_next(1, "root".into()).unwrap().is_some());
    assert!(db.claim_next(1, "root".into()).unwrap().is_some());
    assert!(db.claim_next(1, "root".into()).unwrap().is_none());
    assert_eq!(
        db.call(|c| Ok(c.query_row(
            "SELECT min(attempt) FROM tasks WHERE state='downloading'",
            [],
            |r| r.get::<_, i64>(0)
        )?))
        .unwrap(),
        1
    );
}
#[test]
fn cancel_and_completion_have_exactly_one_winner() {
    let (_dir, db) = setup();
    let mut completed = 0;
    for n in 1..=32 {
        db.enqueue(1, "root".into(), vec![item(n)]).unwrap();
        let job = next(&db);
        let id = job.id;
        let gate = std::sync::Barrier::new(2);
        std::thread::scope(|s| {
            let cancel = s.spawn(|| {
                gate.wait();
                db.control(1, id, Control::Cancel).unwrap()
            });
            gate.wait();
            let won = db.complete_job(job, receipt()).unwrap();
            assert_ne!(won, cancel.join().unwrap());
            completed += i64::from(won);
        });
    }
    let count: i64 = db
        .call(|c| Ok(c.query_row("SELECT count(*) FROM receipts", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(count, completed);
    let rows = db.queue_rows(1, "root".into()).unwrap();
    assert_eq!(rows.len() as i64, completed);
    assert!(rows.iter().all(|r| r["state"] == "completed"));
    let cancelled: i64 = db
        .call(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM tasks WHERE state='cancelled'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(cancelled, 32 - completed);
}
