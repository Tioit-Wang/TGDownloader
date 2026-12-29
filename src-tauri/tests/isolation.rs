#![cfg(windows)]
use std::{
    fs,
    io::{BufRead, BufReader},
    path::PathBuf,
    process::Child,
};
use tg_downloader::profile::Profile;

#[test]
fn single_active_slot_and_hardlink_rejection() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let one = Profile::acquire(data, 1.try_into().unwrap()).unwrap();
    assert!(Profile::acquire(data, 2.try_into().unwrap()).is_err());
    drop(one);
    let foreign = data.join("sentinel");
    fs::write(&foreign, b"test").unwrap();
    fs::hard_link(
        &foreign,
        data.join("engine-v1/1/.telegram_media_downloader/default/grammers.dpapi"),
    )
    .unwrap();
    assert!(Profile::acquire(data, 1.try_into().unwrap()).is_err());
    assert!(Profile::acquire(data, 2.try_into().unwrap()).is_ok());
    assert_eq!(fs::read(foreign).unwrap(), b"test");
}
fn fails(child: Child, reason: &str) {
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success());
    let result = String::from_utf8(out.stdout).unwrap();
    assert!(result.contains(reason), "{result}");
}
#[test]
#[ignore = "requires fixed Windows engine in TGD_TEST_ENGINE"]
fn real_login_lock_crash_and_account_boundary() {
    let exe = PathBuf::from(std::env::var_os("TGD_TEST_ENGINE").unwrap());
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let slot = Profile::acquire(data, 1.try_into().unwrap()).unwrap();
    let mut child = slot.login(&exe).unwrap();
    let mut event = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut event)
        .unwrap();
    assert!(event.contains("\"login\""));
    let dir = data.join("engine-v1/1/.telegram_media_downloader/default");
    assert!(dir.join("client.lock").exists());
    fails(slot.login(&exe).unwrap(), "profile_in_use");
    child.kill().unwrap();
    child.wait().unwrap();
    let proxy = "127.0.0.1:1".parse().unwrap();
    fails(slot.worker(&exe, proxy).unwrap(), "missing_session");
    let marker = dir.join("grammers.dpapi");
    fs::write(&marker, b"not a session").unwrap();
    fails(slot.login(&exe).unwrap(), "profile_exists");
    drop(slot);
    let other = Profile::acquire(data, 2.try_into().unwrap()).unwrap();
    fails(other.worker(&exe, proxy).unwrap(), "missing_session");
    assert!(
        data.join("engine-v1/2/.telegram_media_downloader/default/client.lock")
            .exists()
    );
    assert_eq!(fs::read(marker).unwrap(), b"not a session");
}
