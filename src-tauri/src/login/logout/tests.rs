use super::*;
use std::{fs, path::PathBuf};

const PROXY: &str = "127.0.0.1:31415";
const SESSION: &str = ".telegram_media_downloader/default/grammers.dpapi";
fn attempt() -> String {
    "a".repeat(32)
}
fn acquire(data: &Path) -> Profile {
    Profile::acquire(data, NonZeroU64::MIN).unwrap()
}
fn home(data: &Path) -> PathBuf {
    data.join("engine-v1/1")
        .join(format!("login-{}", attempt()))
}
fn setup(data: &Path) -> Store {
    let db = Store::open(&data.join("tasks.db")).unwrap();
    require_empty(&db).unwrap();
    let slot = acquire(data);
    let _stage = slot.login_stage(&attempt(), true).unwrap();
    prepare(&db, attempt(), PROXY).unwrap();
    assert!(prepare(&db, "b".repeat(32), PROXY).is_err());
    assert!(require_empty(&db).is_err());
    db
}

#[test]
fn precommit_failure_only_tidies_empty_stage() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let slot = acquire(data);
    assert!(slot.login_stage("../1", false).is_err());
    let stage = slot.login_stage(&attempt(), true).unwrap();
    assert!(slot.login_stage(&attempt(), true).is_err());
    let dir = home(data).join(SESSION).parent().unwrap().to_owned();
    fs::write(dir.join("client.lock"), b"fixture").unwrap();
    stage.tidy_stage();
    assert!(!home(data).exists());
    let stage = slot.login_stage(&attempt(), true).unwrap();
    fs::write(dir.join("grammers.dpapi"), b"unexpected").unwrap();
    stage.tidy_stage();
    assert_eq!(fs::read(home(data).join(SESSION)).unwrap(), b"unexpected");
}

#[test]
fn restart_never_discards_unverified_or_normal_session() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let db = setup(data);
    let stage = acquire(data).login_stage(&attempt(), false).unwrap();
    assert!(verified(&db, attempt(), 42, "c".repeat(64), &stage).is_err());
    let staged = home(data).join(SESSION);
    fs::write(&staged, b"unverified").unwrap();
    assert!(verified(&db, attempt(), 42, "z".repeat(64), &stage).is_err());
    assert!(state(data).is_err());
    drop(stage);
    drop(db);
    let normal = data.join("engine-v1/1").join(SESSION);
    fs::write(&normal, b"normal").unwrap();
    for _ in 0..2 {
        assert_eq!(
            state(data).unwrap(),
            json!({"user":null,"proxy":null,"pending":true})
        );
        assert_eq!(fs::read(&staged).unwrap(), b"unverified");
    }
    let db = Store::open(&data.join("tasks.db")).unwrap();
    assert!(discard(&db, acquire(data), "b".repeat(32)).is_err());
    assert!(staged.exists());
    discard(&db, acquire(data), attempt()).unwrap();
    assert!(!home(data).exists());
    assert!(discard(&db, acquire(data), attempt()).is_err());
    assert_eq!(fs::read(&normal).unwrap(), b"normal");
    require_empty(&db).unwrap();
}

#[test]
fn active_account_and_unsafe_file_block_discard() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let db = setup(data);
    let staged = home(data).join(SESSION);
    let other = data.join("fixture");
    fs::write(&other, b"fixture").unwrap();
    fs::hard_link(&other, &staged).unwrap();
    assert!(discard(&db, acquire(data), attempt()).is_err());
    assert!(pending(&db).unwrap().is_some());
    fs::remove_file(&other).unwrap();
    db.register(42, "c".repeat(64)).unwrap();
    assert!(discard(&db, acquire(data), attempt()).is_err());
    assert_eq!(fs::read(staged).unwrap(), b"fixture");
    assert_eq!(db.owner().unwrap(), Some((42, "c".repeat(64))));
}

#[test]
fn restart_after_verified_and_interrupted_move() {
    for abort_after_move in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let db = setup(data);
        let stage = acquire(data).login_stage(&attempt(), false).unwrap();
        let staged = home(data).join(SESSION);
        let normal = data.join("engine-v1/1").join(SESSION);
        fs::write(&staged, [7; 9000]).unwrap();
        verified(&db, attempt(), 42, "c".repeat(64), &stage).unwrap();
        drop(stage);
        assert!(discard(&db, acquire(data), attempt()).is_err());
        if abort_after_move {
            db.call(|c| {c.execute_batch("CREATE TEMP TRIGGER fail BEFORE DELETE ON login_pending BEGIN SELECT RAISE(ABORT,'fixture'); END;")?;Ok(())}).unwrap();
            assert!(complete(&db, acquire(data), attempt()).is_err());
            assert!(normal.exists());
            assert_eq!(db.owner().unwrap(), None);
        }
        drop(db);
        let expected = json!({"user":"42","proxy":PROXY,"pending":false});
        assert_eq!(state(data).unwrap(), expected);
        assert_eq!(state(data).unwrap(), expected);
        assert_eq!(fs::read(&normal).unwrap(), [7; 9000]);
        assert!(!home(data).exists());
    }
}

#[test]
fn rejects_changed_stage_and_conflicting_normal_profile() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let db = setup(data);
    let stage = acquire(data).login_stage(&attempt(), false).unwrap();
    let staged = home(data).join(SESSION);
    let normal = data.join("engine-v1/1").join(SESSION);
    fs::write(&staged, b"verified").unwrap();
    verified(&db, attempt(), 42, "c".repeat(64), &stage).unwrap();
    drop(stage);
    fs::write(&staged, b"replaced").unwrap();
    assert_eq!(state(data).unwrap()["pending"], true);
    assert_eq!(fs::read(&staged).unwrap(), b"replaced");
    assert!(!normal.exists());
    fs::write(&staged, b"verified").unwrap();
    fs::write(&normal, b"normal").unwrap();
    assert!(state(data).is_err());
    assert_eq!(fs::read(normal).unwrap(), b"normal");
    assert_eq!(fs::read(staged).unwrap(), b"verified");
    assert_eq!(db.owner().unwrap(), None);
}

#[test]
fn missing_staged_file_is_recoverable_by_confirmation() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let db = setup(data);
    let stage = acquire(data).login_stage(&attempt(), false).unwrap();
    let staged = home(data).join(SESSION);
    fs::write(&staged, b"fixture").unwrap();
    verified(&db, attempt(), 42, "c".repeat(64), &stage).unwrap();
    drop(stage);
    fs::remove_file(&staged).unwrap();
    assert_eq!(state(data).unwrap()["pending"], true);
    assert_eq!(db.owner().unwrap(), None);
    discard(&db, acquire(data), attempt()).unwrap();
    require_empty(&db).unwrap();
    assert!(!home(data).exists());
}

#[test]
fn legacy_owner_and_proxy_update_are_account_scoped() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let db = Store::open(&data.join("tasks.db")).unwrap();
    db.register(42, "c".repeat(64)).unwrap();
    assert_eq!(
        state(data).unwrap(),
        json!({"user":"42","proxy":null,"pending":false})
    );
    assert!(update_proxy(&db, "7".into(), PROXY).is_err());
    assert_eq!(update_proxy(&db, "42".into(), PROXY).unwrap(), PROXY);
    for invalid in [
        "127.0.0.1:0",
        "127.0.0.2:9",
        "user:pass@127.0.0.1:1234",
        "127.0.0.1:65536",
        "",
    ] {
        assert!(update_proxy(&db, "42".into(), invalid).is_err());
    }
    assert_eq!(state(data).unwrap()["proxy"], PROXY);
    deactivate(&db, 42).unwrap();
    recover(data).unwrap();
    db.register(7, "d".repeat(64)).unwrap();
    assert!(state(data).unwrap()["proxy"].is_null());
    assert!(update_proxy(&db, "42".into(), PROXY).is_err());
    update_proxy(&db, "7".into(), "127.0.0.1:5000").unwrap();
    assert_eq!(state(data).unwrap()["proxy"], "127.0.0.1:5000");
    assert_eq!(
        db.call(|c| Ok(c.query_row(
            "SELECT port FROM account_proxy WHERE account=42",
            [],
            |r| r.get::<_, u16>(0)
        )?))
        .unwrap(),
        31415
    );
}
