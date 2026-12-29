use super::*;
use std::io::{self, Write};

#[derive(Debug)]
pub(super) enum Action {
    ConnectRetry,
    Interrupted,
    Reconnected,
    PlatformWait,
    Completed,
    Exhausted,
}

// Called under the queue execution lock. Never accept arbitrary log text.
fn append(data: &Path, event: Action, limit: u64) -> io::Result<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let line = format!("{now} {event:?}\n");
    let path = data.join("queue.log");
    if let Ok(meta) = path.symlink_metadata() {
        if !meta.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if meta.len().saturating_add(line.len() as u64) > limit {
            std::fs::rename(&path, data.join("queue.log.1"))?;
        }
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(line.as_bytes())
}
pub(super) fn record_event(data: &Path, event: Action) {
    let _ = append(data, event, 1024 * 1024);
}

pub(super) fn connect<T>(
    data: &Path,
    mut attempt: impl FnMut() -> Result<T>,
    mut wait: impl FnMut(u32) -> Result<()>,
) -> Result<T> {
    for seconds in [2, 5, 15] {
        match attempt() {
            Err(NETWORK) => {
                record_event(data, Action::ConnectRetry);
                wait(seconds)?;
            }
            other => return other,
        }
    }
    attempt()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_same_loopback_proxy_after_disconnect() {
        use std::net::TcpListener;
        let d = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let mut calls = 0;
        let mut delays = vec![];
        let result = connect(
            d.path(),
            || {
                calls += 1;
                let endpoint = address.clone();
                let request = std::thread::spawn(move || crate::proxy::probe(&endpoint));
                let (mut client, _) = listener.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut hello = [0; 3];
                client.read_exact(&mut hello).unwrap();
                assert_eq!(hello, [5, 1, 0]);
                if calls > 1 {
                    client.write_all(&[5, 0]).unwrap();
                    let mut target = [0; 23];
                    client.read_exact(&mut target).unwrap();
                    assert_eq!(&target, b"\x05\x01\x00\x03\x10api.telegram.org\x01\xbb");
                    client.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).unwrap();
                }
                drop(client);
                request.join().unwrap().map_err(|_| NETWORK)
            },
            |n| {
                delays.push(n);
                Ok(())
            },
        );
        assert!(result.is_ok());
        assert_eq!(calls, 2);
        assert_eq!(delays, [2]);
    }
    #[test]
    fn recovery_rotation_is_bounded_and_event_only() {
        let d = tempfile::tempdir().unwrap();
        for _ in 0..12 {
            append(d.path(), Action::Interrupted, 40).unwrap();
        }
        assert_eq!(d.path().read_dir().unwrap().count(), 2);
        for name in ["queue.log", "queue.log.1"] {
            let text = std::fs::read_to_string(d.path().join(name)).unwrap();
            assert!(text.len() <= 40);
            let (time, event) = text.trim().split_once(' ').unwrap();
            assert!(time.parse::<u64>().is_ok());
            assert_eq!(event, "Interrupted");
        }
    }
    #[test]
    fn recovery_bounded_connection_and_fail_closed() {
        let d = tempfile::tempdir().unwrap();
        let mut delays = vec![];
        let mut tries = 0;
        let result = connect(
            d.path(),
            || {
                tries += 1;
                Err::<(), _>(NETWORK)
            },
            |n| {
                delays.push(n);
                Ok(())
            },
        );
        assert_eq!(result, Err(NETWORK));
        assert_eq!(tries, 4);
        assert_eq!(delays, [2, 5, 15]);
        for reason in ["平台等待", "账号身份不匹配", "引擎请求或响应异常"] {
            assert_eq!(
                connect(d.path(), || Err::<(), _>(reason), |_| panic!()),
                Err(reason)
            );
        }
        assert_eq!(
            connect(d.path(), || Err::<(), _>(NETWORK), |_| Err("任务已停止")),
            Err("任务已停止")
        );
        assert!(!transient("flood_wait"));
        assert!(!transient("auth_key_unregistered"));
        assert!(transient("part_network_exhausted"));
    }
    #[test]
    fn recovery_crashed_worker_replaced() {
        let d = tempfile::tempdir().unwrap();
        let mut tries = 0;
        let result = connect(
            d.path(),
            || {
                tries += 1;
                let mut worker =
                    crate::ipc::tests::open(if tries == 1 { "crash" } else { "ok" }).unwrap();
                query(&mut worker, json!({"method":"status"}))
            },
            |_| Ok(()),
        );
        assert_eq!(result, Ok(json!(true)));
        assert_eq!(tries, 2);
    }
}
