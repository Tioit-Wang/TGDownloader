use super::Check;
use std::{env, fs, process::Command};

#[tokio::test]
async fn refused_receipt_and_download() {
    const CHILD: &str = "TGD_TEST_RESERVE_CHILD";
    if env::var_os(CHILD).is_none() {
        // Opt in to the high-floor case only on a known smaller test volume.
        let mut values = vec!["0"];
        if env::var_os("TGD_TEST_SMALL_VOLUME").is_some() {
            values.push("8192");
        }
        for value in values {
            let output = Command::new(env::current_exe().unwrap())
                .args([
                    "--exact",
                    "queue::reserve_process::refused_receipt_and_download",
                ])
                .env(CHILD, "1")
                .env_remove("TGD_RESERVE_FILE")
                .env("TGD_RESERVE_GIB", value)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        }
        return;
    }
    let error = match env::var("TGD_RESERVE_GIB").unwrap().as_str() {
        "0" => "disk_space_unknown",
        "8192" => "disk_space_low",
        _ => panic!("invalid fixture"),
    };
    let dir = env::temp_dir().join(format!("reserve-test-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let receipt = Check::Record(dir.join("receipt"));
    assert_eq!(receipt.verify([1; 32]), Err(error));
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    let dest = dir.join("output");
    let target = tdl_rust::transfer::Target {
        path: &dest,
        directory: None,
        check: None,
    };
    let result = tdl_rust::transfer::download_to(
        target,
        "fixture",
        3,
        1,
        128 << 10,
        |_, _| async { panic!("unexpected fetch") },
        |_, _| panic!("unexpected progress"),
    )
    .await;
    assert_eq!(result.err(), Some(error));
    tdl_rust::transfer::drain_output(&dest).await;
    assert!(!dest.exists());
    for entry in fs::read_dir(&dir).unwrap() {
        let entry = entry.unwrap();
        assert_eq!(entry.metadata().unwrap().len(), 0);
        fs::remove_file(entry.path()).unwrap();
    }
    fs::remove_dir(dir).unwrap();
}

#[test]
fn live_reserve_across_blocks() {
    use std::io::Write;
    const CHILD: &str = "TGD_TEST_LIVE_CHILD";
    // Opt-in integration driver: use only a fresh output under the test Profile.
    if env::args().any(|arg| arg == "live-profile-driver") {
        assert!(env::var_os("TGD_RESERVE_FILE").is_some());
        let mut file = fs::File::create_new("live-test-output").unwrap();
        for expected in [None, Some("disk_space_low"), None] {
            let mut line = String::new();
            std::io::stdin().read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "block");
            let permit = tdl_rust::reserve::acquire(&file, 1);
            assert_eq!(permit.as_ref().err().copied(), expected);
            if permit.is_ok() {
                file.write_all(b"x").unwrap();
            }
            println!("live-block-ok");
        }
        assert_eq!(file.metadata().unwrap().len(), 2);
        return;
    }
    let small = env::var_os("TGD_TEST_SMALL_VOLUME").is_some();
    let Ok(mode) = env::var(CHILD) else {
        let dir = env::temp_dir().join(format!("live-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("policy");
        let mut options = fs::File::options();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .create_new(true)
            .write(true)
            .open(&path)
            .unwrap()
            .write_all(b"5")
            .unwrap();
        for mode in ["live", "restart"] {
            let output = Command::new(env::current_exe().unwrap())
                .args([
                    "--exact",
                    "queue::reserve_process::live_reserve_across_blocks",
                ])
                .env(CHILD, mode)
                .env("TGD_RESERVE_GIB", "1")
                .env("TGD_RESERVE_FILE", &path)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
        return;
    };
    let path = std::path::PathBuf::from(env::var_os("TGD_RESERVE_FILE").unwrap());
    let dest = path.with_extension("output");
    let mut file = fs::File::create_new(&dest).unwrap();
    let mut block = || {
        let _permit = tdl_rust::reserve::acquire(&file, 1)?;
        file.write_all(b"x").unwrap();
        Ok(())
    };
    if mode == "live" {
        if small {
            assert_eq!(block(), Ok(()));
            fs::write(&path, "8192").unwrap();
            assert_eq!(block(), Err("disk_space_low"));
            fs::write(&path, "5").unwrap();
            assert_eq!(block(), Ok(()));
        }
        for bad in ["0", "8193", "05", "1.5", "+1", "5\n", "", "10000"] {
            fs::write(&path, bad).unwrap();
            assert_eq!(block(), Err("disk_space_unknown"));
        }
        let moved = path.with_extension("saved");
        fs::rename(&path, &moved).unwrap();
        assert_eq!(block(), Err("disk_space_unknown"));
        fs::rename(moved, &path).unwrap();
        fs::write(&path, "8192").unwrap();
    } else if small {
        assert_eq!(block(), Err("disk_space_low"));
    }
    drop(file);
    assert_eq!(
        fs::metadata(&dest).unwrap().len(),
        if small && mode == "live" { 2 } else { 0 }
    );
    fs::remove_file(dest).unwrap();
}
