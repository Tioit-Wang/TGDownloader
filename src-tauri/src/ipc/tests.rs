use super::*;
use std::process::{Command, Stdio};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};
const WAIT: Duration = Duration::from_secs(5);
pub(crate) fn with_profile(profile: Profile, mode: &str) -> Worker {
    let mut worker = open(mode).unwrap();
    worker.bind(profile);
    worker
}

pub(crate) fn open(mode: &str) -> Result<Worker> {
    let mut command = Command::new("node");
    command
        .arg("-e")
        .arg(if mode == "shared" {
            include_str!("shared.cjs")
        } else {
            include_str!("mock.cjs")
        })
        .arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    #[cfg(windows)]
    let child = command.spawn().unwrap();
    #[cfg(unix)]
    let child = spawn_guarded(command).unwrap();
    Worker::attach(child, &std::env::temp_dir(), 42, &"a".repeat(64), WAIT)
}
#[test]
fn group_pages_validate_snapshot() {
    let rows = crate::workspace::groups(&mut open("groups").unwrap()).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["protected"], true);
    for mode in ["groups-loop", "groups-short"] {
        assert!(crate::workspace::groups(&mut open(mode).unwrap()).is_err());
    }
}
#[test]
fn reject_wrong_version_epoch_user_binding() {
    for mode in [
        "version",
        "epoch",
        "caps",
        "unpaced",
        "missing:binding",
        "missing:identity",
        "missing:cleanup",
        "missing:byte_pacing_unlimited_v1",
        "missing:disk_reserve_v1",
        "missing:catalog_review",
        "missing:catalog_counts",
        "missing:disk_reserve_live_v1",
        "missing:playback_cap_v1",
        "missing:photo_meter_v1",
        "missing:cover_batch_v1",
        "missing:discovery_hints_v1",
    ] {
        assert_eq!(open(mode).err(), Some(Failure::Protocol));
    }
    for mode in ["identity", "binding"] {
        assert_eq!(open(mode).err(), Some(Failure::Identity));
    }
}
#[test]
fn progress_cancel_terminal_once() {
    let mut w = open("cancel").unwrap();
    let id = w.send(json!({"method":"download"}), WAIT).unwrap();
    let e = w.receive().unwrap();
    assert_eq!((e.id, e.kind, e.data), (id, Kind::Progress, json!(10)));
    let cancel = w.cancel(id, WAIT).unwrap();
    assert_eq!(cancel, id + 1);
    let e = w.receive().unwrap();
    assert_eq!((e.id, e.kind), (cancel, Kind::Result));
    let e = w.receive().unwrap();
    assert_eq!(
        (e.id, e.kind, e.data),
        (id, Kind::Error, json!("cancelled"))
    );
    assert_eq!(w.cancel(id, WAIT), Err(Failure::InvalidRequest));
    // The background reader may already have rejected the duplicate terminal.
    let result = w
        .send(json!({"method":"status"}), WAIT)
        .and_then(|_| w.receive());
    assert_eq!(result.unwrap_err(), Failure::Protocol);
}
#[test]
fn silent_transfer_can_cancel_after_poll_and_deadline_still_kills() {
    let mut w = open("silent").unwrap();
    let id = w.send(json!({"method":"download"}), WAIT).unwrap();
    assert!(
        w.receive_slice(Duration::from_millis(25))
            .unwrap()
            .is_none()
    );
    let cancel = w.cancel(id, WAIT).unwrap();
    assert_eq!(w.receive().unwrap().id, cancel);
    let terminal = w.receive().unwrap();
    assert_eq!((terminal.id, terminal.kind), (id, Kind::Error));
    w.send(json!({"method":"download"}), Duration::from_millis(100))
        .unwrap();
    assert_eq!(w.receive_slice(WAIT).unwrap_err(), Failure::Timeout);
    assert!(
        w.core
            .process
            .lock()
            .unwrap()
            .0
            .try_wait()
            .unwrap()
            .is_some()
    );
}
#[test]
fn eof_crash_timeout_and_restart() {
    for (mode, err) in [
        ("crash", Failure::Disconnected),
        ("hang", Failure::Timeout),
        ("id", Failure::Protocol),
    ] {
        let mut w = open(mode).unwrap();
        w.send(
            json!({"method":"status"}),
            if mode == "hang" {
                Duration::from_millis(100)
            } else {
                WAIT
            },
        )
        .unwrap();
        assert_eq!(w.receive().unwrap_err(), err);
        assert!(
            w.core
                .process
                .lock()
                .unwrap()
                .0
                .try_wait()
                .unwrap()
                .is_some()
        );
        let mut next = open("ok").unwrap();
        assert_ne!(next.core.epoch, w.core.epoch);
        next.send(json!({"method":"status"}), WAIT).unwrap();
        assert_eq!(next.receive().unwrap().kind, Kind::Result);
    }
}
#[test]
fn drop_reaps_process() {
    let w = open("hang").unwrap();
    #[cfg(unix)]
    {
        let pid = w.core.process.lock().unwrap().0.id() as libc::pid_t;
        // SAFETY: query our fixture only, without sending any signals.
        assert_eq!(unsafe { libc::getpgid(pid) }, pid);
        drop(w);
        // SAFETY: no status buffer is required. The child must already be reaped.
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
    #[cfg(windows)]
    // SAFETY: retain a separate synchronization handle across Worker destruction.
    unsafe {
        let raw = OpenProcess(
            PROCESS_SYNCHRONIZE,
            0,
            w.core.process.lock().unwrap().0.id(),
        );
        assert!(!raw.is_null());
        let handle = OwnedHandle::from_raw_handle(raw);
        drop(w);
        assert_eq!(WaitForSingleObject(handle.as_raw_handle(), 3000), 0);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn shared_engine_outlives_launching_thread() {
    let mut w = thread::spawn(|| open("ok").unwrap()).join().unwrap();
    w.send(json!({"method":"status"}), WAIT).unwrap();
    assert_eq!(w.receive().unwrap().kind, Kind::Result);
}

#[test]
fn broken_pipe_and_partial_frame() {
    for (bytes, expected) in [("", Failure::Disconnected), ("{", Failure::Protocol)] {
        let (reader, mut writer) = std::io::pipe().unwrap();
        writer.write_all(bytes.as_bytes()).unwrap();
        drop(writer);
        assert_eq!(read_frame(&mut BufReader::new(reader)), Err(expected));
    }
}

#[test]
fn shared_transport_failure_wakes_other_clients() {
    let mut queue = open("hang").unwrap();
    let mut player = queue.fork();
    queue.send(json!({"method":"download"}), WAIT).unwrap();
    player
        .send(json!({"method":"video_part"}), Duration::from_millis(80))
        .unwrap();
    assert_eq!(player.receive().unwrap_err(), Failure::Timeout);
    assert!(queue.receive_slice(Duration::from_millis(500)).is_err());
    assert!(!queue.connected());
    assert!(queue.send(json!({"method":"status"}), WAIT).is_err());
}
