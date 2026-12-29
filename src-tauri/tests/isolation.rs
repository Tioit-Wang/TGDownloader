use std::{
    fs,
    io::{BufRead, BufReader},
    path::PathBuf,
    process::Child,
};
use tg_downloader::profile::Profile;

#[cfg(windows)]
const SESSION: &str = "grammers.dpapi";
#[cfg(unix)]
const SESSION: &str = "grammers.vault";

fn fixture(path: &std::path::Path, bytes: &[u8]) {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .create_new(true)
        .write(true)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

#[test]
fn single_active_slot_and_hardlink_rejection() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let one = Profile::acquire(data, 1.try_into().unwrap()).unwrap();
    assert!(Profile::acquire(data, 2.try_into().unwrap()).is_err());
    drop(one);
    let foreign = data.join("sentinel");
    fixture(&foreign, b"test");
    fs::hard_link(
        &foreign,
        data.join("engine-v1/1/.telegram_media_downloader/default")
            .join(SESSION),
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
#[ignore = "requires fixed offline engine in TGD_TEST_ENGINE"]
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
    let marker = dir.join(SESSION);
    fixture(&marker, b"not a session");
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

#[cfg(unix)]
#[test]
fn unix_private_paths_and_engine_environment() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().canonicalize().unwrap();
    let exe = data.join("fixture");
    fixture(&exe, b"#!/bin/sh\nprintf '%s\\n' \"$HOME\" \"$USERPROFILE\" \"$PWD\" \"$TMD_PROFILE_DIR\" \"$TMD_KEY_FILE\"\n");
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    for id in [1_u64, 2] {
        let profile = Profile::acquire(&data, id.try_into().unwrap()).unwrap();
        let base = data.join("engine-v1");
        let home = base.join(id.to_string());
        let parent = home.join(".telegram_media_downloader");
        let dir = parent.join("default");
        let key = dir.join("profile.key");
        for path in [&base, &home, &parent, &dir] {
            assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o700);
        }
        assert_eq!(
            base.join("active.lock").metadata().unwrap().mode() & 0o777,
            0o600
        );
        let proxy = "127.0.0.1:1".parse().unwrap();
        for child in [
            profile.login(&exe).unwrap(),
            profile.worker(&exe, proxy).unwrap(),
        ] {
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success());
            let paths = String::from_utf8(out.stdout).unwrap();
            assert_eq!(
                paths.lines().map(PathBuf::from).collect::<Vec<_>>(),
                [&home, &home, &home, &dir, &key].map(PathBuf::from)
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn unix_rejects_symlinks_hardlinked_keys_and_loose_permissions() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let acquire = || Profile::acquire(data, std::num::NonZeroU64::MIN);
    let alias = data.join("alias");
    symlink(data, &alias).unwrap();
    assert!(Profile::acquire(&alias.join("new"), std::num::NonZeroU64::MIN).is_err());
    assert!(!data.join("new").exists());
    drop(acquire().unwrap());
    let dir = data.join("engine-v1/1/.telegram_media_downloader/default");
    let foreign = data.join("sentinel");
    fixture(&foreign, &[13; 32]);
    for path in [
        dir.join("profile.key"),
        dir.join(SESSION),
        data.join("engine-v1/active.lock"),
    ] {
        if path.exists() {
            fs::remove_file(&path).unwrap();
        }
        symlink(&foreign, &path).unwrap();
        assert!(acquire().is_err());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&foreign, &path).unwrap();
        assert!(acquire().is_err());
        fs::remove_file(&path).unwrap();
        fixture(&path, b"fixture");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(acquire().is_err());
        fs::remove_file(path).unwrap();
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(acquire().is_err());
    fs::remove_dir(&dir).unwrap();
    symlink(data, &dir).unwrap();
    assert!(acquire().is_err());
    assert_eq!(fs::read(foreign).unwrap(), [13; 32]);
}
