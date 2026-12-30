//! Aggregate transport bytes across all DCs, including retries and control traffic.
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

static RX: AtomicU64 = AtomicU64::new(0);
static TX: AtomicU64 = AtomicU64::new(0);

pub(crate) fn read(n: usize) {
    RX.fetch_add(n as u64, Relaxed);
}
pub(crate) fn written(n: usize) {
    TX.fetch_add(n as u64, Relaxed);
}

// Cumulative snapshots tolerate lost samples. The desktop owns the pipe and
// drains it independently of command responses. Never block the sender loop.
fn report() -> std::io::Result<()> {
    writeln!(
        std::io::stderr().lock(),
        "TGD_NET1 {} {}",
        RX.load(Relaxed),
        TX.load(Relaxed)
    )
}

pub struct Reporter;
impl Reporter {
    pub fn start() -> Option<Self> {
        if std::env::var_os("TGD_NET_PIPE").as_deref() != Some(std::ffi::OsStr::new("1")) {
            return None;
        }
        std::thread::Builder::new()
            .name("net-meter".into())
            .spawn(|| {
                let mut previous = (0, 0);
                loop {
                    std::thread::sleep(Duration::from_millis(250));
                    let now = (RX.load(Relaxed), TX.load(Relaxed));
                    if now != previous && report().is_err() {
                        break;
                    }
                    previous = now;
                }
            })
            .ok()?;
        Some(Self)
    }
}
impl Drop for Reporter {
    fn drop(&mut self) {
        let _ = report();
    }
}
