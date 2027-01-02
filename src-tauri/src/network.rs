//! App traffic, not system-wide adapter or disk I/O. Each engine has its own baseline.
use std::{
    io::{self, BufRead, BufReader, Read},
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

static RX: AtomicU64 = AtomicU64::new(0);
static TX: AtomicU64 = AtomicU64::new(0);

pub(crate) fn add(rx: u64, tx: u64) {
    RX.fetch_add(rx, Relaxed);
    TX.fetch_add(tx, Relaxed);
}

#[tauri::command]
pub fn network_totals() -> [u64; 2] {
    [RX.load(Relaxed), TX.load(Relaxed)]
}

// Never forward or store arbitrary engine stderr. Discard overlong lines in
// bounded chunks, but keep draining the pipe so the child cannot get stuck.
fn drain(input: impl Read, mut record: impl FnMut(u64, u64)) -> io::Result<()> {
    let mut reader = BufReader::new(input);
    let mut previous = (0, 0);
    let mut buf = Vec::with_capacity(64);
    loop {
        buf.clear();
        if reader.by_ref().take(64).read_until(b'\n', &mut buf)? == 0 {
            return Ok(());
        }
        if !buf.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
            continue;
        }
        if let Ok(line) = std::str::from_utf8(&buf) {
            if line.contains("overflowed its stack") || line.contains("stack overflow") {
                crate::diagnostics::mark("engine-stack", 1, 0);
            } else if let Some((source, line)) = line
                .trim_end()
                .strip_prefix("worker panic at ")
                .and_then(|s| s.split_once(" line "))
            {
                let source = match source {
                    "cover_gate.rs" => 1,
                    "cover_batch.rs" => 2,
                    "media_cover.rs" => 3,
                    "file.rs" => 4,
                    "hub.rs" => 5,
                    "mod.rs" => 6,
                    "client.rs" => 7,
                    "sender.rs" => 8,
                    "enums.rs" => 9,
                    "types.rs" => 10,
                    _ => 0,
                };
                crate::diagnostics::mark("engine-panic", source, line.parse().unwrap_or(0));
            }
        }
        let Some(line) = std::str::from_utf8(&buf)
            .ok()
            .and_then(|s| s.strip_prefix("TGD_NET1 "))
        else {
            continue;
        };
        let Some((rx, tx)) = line.trim_end().split_once(' ') else {
            continue;
        };
        let (Ok(rx), Ok(tx)) = (rx.parse::<u64>(), tx.parse::<u64>()) else {
            continue;
        };
        if rx >= previous.0 && tx >= previous.1 {
            record(rx - previous.0, tx - previous.1);
            previous = (rx, tx);
        }
    }
}

pub(crate) fn attach(child: &mut std::process::Child) {
    if let Some(pipe) = child.stderr.take() {
        let _ = std::thread::Builder::new()
            .name("engine-network".into())
            .spawn(move || {
                let _ = drain(pipe, add);
            });
    }
}

// Measure LAN connections below TLS. A same-machine Web viewer is not an
// external transfer, and the desktop's custom video protocol is never counted.
pub(crate) struct Lan(pub tokio::net::TcpStream, pub bool);
impl AsyncRead for Lan {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let result = Pin::new(&mut self.0).poll_read(cx, buf);
        if self.1 {
            add((buf.filled().len() - before) as u64, 0);
        }
        result
    }
}
impl AsyncWrite for Lan {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.0).poll_write(cx, buf);
        if self.1
            && let Poll::Ready(Ok(n)) = result
        {
            add(0, n as u64);
        }
        result
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multiple_engines_restarts_duplicates_and_untrusted_stderr() {
        let mut totals = [0, 0];
        for data in [
            format!(
                "{}TGD_NET1 300 500\nTGD_NET1 20 5\nTGD_NET1 20 5\nTGD_NET1 4 9\nTGD_NET1 50 10\n",
                "x".repeat(128)
            ),
            "unrelated\nTGD_NET1 -1 1\nTGD_NET1 7 2\nTGD_NET1 12 8".into(),
        ] {
            drain(data.as_bytes(), |rx, tx| {
                totals[0] += rx;
                totals[1] += tx;
            })
            .unwrap();
        }
        assert_eq!(totals, [57, 12]);
    }
}
