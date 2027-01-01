//! Bounded operational logs. Only enums and numeric measurements cross the
//! writer boundary. Never log raw engine errors, requests, paths or IDs.
use crate::{ipc::Failure, links::RequestFailure};
use serde_json::Value;
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::{OnceLock, mpsc},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

static WRITER: OnceLock<mpsc::SyncSender<Entry>> = OnceLock::new();
#[derive(Debug, Clone, Copy)]
pub(crate) enum Event {
    Startup,
    Login,
    ProxyTest,
    BotRetry,
    Transport,
    History,
    CursorChanged,
    MissingBoundary,
    CommitFailed,
    Dialogs,
    Catalog,
    VideoPart,
    Cover,
    Download,
    Cancel,
    Cleanup,
    Engine,
    PreviewOpen,
    PreviewClose,
}
impl Event {
    fn file(self) -> &'static str {
        match self {
            Self::Startup | Self::Login => "app.log",
            Self::ProxyTest | Self::BotRetry | Self::Transport | Self::Engine => "network.log",
            Self::History
            | Self::Dialogs
            | Self::Catalog
            | Self::CursorChanged
            | Self::MissingBoundary
            | Self::CommitFailed => "sync.log",
            Self::VideoPart | Self::Cover | Self::PreviewOpen | Self::PreviewClose => {
                "playback.log"
            }
            Self::Download | Self::Cancel | Self::Cleanup => "download.log",
        }
    }
    pub(crate) fn command(command: &Value) -> Self {
        match command["op"].as_str() {
            Some("download") => Self::Download,
            Some("cancel") => Self::Cancel,
            Some("cleanup") => Self::Cleanup,
            Some("read") => match command["args"]["method"].as_str() {
                Some("history") => Self::History,
                Some("dialogs" | "cover_dialog") => Self::Dialogs,
                Some("video_part") => Self::VideoPart,
                Some("media_cover" | "cover_batch") => Self::Cover,
                Some("catalog_review" | "catalog_counts" | "messages" | "album") => Self::Catalog,
                _ => Self::Engine,
            },
            _ => Self::Engine,
        }
    }
    pub(crate) fn finish(self, start: Instant, error: Option<&str>) {
        let ms = start.elapsed().as_millis();
        if error.is_none()
            && ms < 1500
            && matches!(
                self,
                Self::VideoPart | Self::Cover | Self::Engine | Self::Catalog
            )
        {
            return;
        }
        let result = match error {
            None => Outcome::Ok,
            Some(code) => match RequestFailure::from_wire(code) {
                RequestFailure::PlatformWait => Outcome::RateLimited,
                RequestFailure::Expired => Outcome::Expired,
                RequestFailure::Access => Outcome::Access,
                RequestFailure::Transient => Outcome::Network,
                _ => Outcome::Failed,
            },
        };
        self.record(result, ms);
    }
    pub(crate) fn failed(self, failure: &Failure, ms: u128) {
        self.record(
            match failure {
                Failure::Timeout => Outcome::Timeout,
                Failure::Protocol => Outcome::Protocol,
                Failure::Disconnected => Outcome::Disconnected,
                _ => Outcome::Failed,
            },
            ms,
        );
    }
    pub(crate) fn skipped(self) {
        self.record(Outcome::Skipped, 0);
    }
    pub(crate) fn status(self, ok: bool) {
        self.record(if ok { Outcome::Ok } else { Outcome::Failed }, 0)
    }
    fn record(self, outcome: Outcome, ms: u128) {
        if let Some(tx) = WRITER.get() {
            let at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            let _ = tx.try_send(Entry {
                at,
                event: self,
                outcome,
                ms,
            });
        }
    }
}
#[derive(Debug)]
enum Outcome {
    Ok,
    Skipped,
    Failed,
    RateLimited,
    Expired,
    Access,
    Network,
    Timeout,
    Protocol,
    Disconnected,
}
struct Entry {
    at: u128,
    event: Event,
    outcome: Outcome,
    ms: u128,
}
impl Entry {
    fn line(&self) -> String {
        let level = match self.outcome {
            Outcome::Ok if self.ms < 1500 || matches!(self.event, Event::Download) => "INFO",
            Outcome::Protocol | Outcome::Failed => "ERROR",
            _ => "WARN",
        };
        format!(
            "{} {level} {:?} {:?} elapsed_ms={}\n",
            self.at, self.event, self.outcome, self.ms
        )
    }
    fn append(&self, dir: &Path, limit: u64) -> io::Result<()> {
        let file = self.event.file();
        let path = dir.join(file);
        let line = self.line();
        match path.symlink_metadata() {
            Ok(meta) => {
                if !meta.is_file() {
                    return Err(io::ErrorKind::InvalidInput.into());
                }
                if meta.len() + line.len() as u64 > limit {
                    fs::rename(&path, dir.join(format!("{file}.1")))?;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        options
            .create(true)
            .append(true)
            .open(path)?
            .write_all(line.as_bytes())
    }
}
pub fn init(app: &tauri::AppHandle) {
    let Ok(data) = crate::workspace::data_dir(app) else {
        return;
    };
    let dir = data.join("logs");
    #[cfg(unix)]
    let Ok(dir) = crate::storage::unix::directory(&dir, true) else {
        return;
    };
    #[cfg(windows)]
    if fs::create_dir_all(&dir).is_err() || !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return;
    }
    let (tx, rx) = mpsc::sync_channel::<Entry>(512);
    if std::thread::Builder::new()
        .name("event-log".into())
        .spawn(move || {
            for entry in rx {
                let _ = entry.append(&dir, 1024 * 1024);
            }
        })
        .is_ok()
        && WRITER.set(tx).is_ok()
    {
        Event::Startup.status(true)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn categorized_rotated_and_redacted() {
        let dir = tempfile::tempdir().unwrap();
        for (method, name) in [
            ("history", "sync"),
            ("media_cover", "playback"),
            ("not-a-public-value", "network"),
        ] {
            let event = Event::command(
                &serde_json::json!({"op":"read","args":{"method":method,"peer":"private"}}),
            );
            for at in 0..30 {
                Entry {
                    at,
                    event,
                    outcome: Outcome::Timeout,
                    ms: 123,
                }
                .append(dir.path(), 100)
                .unwrap();
            }
            for suffix in ["", ".1"] {
                let text =
                    fs::read_to_string(dir.path().join(format!("{name}.log{suffix}"))).unwrap();
                assert!(
                    text.len() <= 100
                        && text.contains("WARN")
                        && text.contains("Timeout elapsed_ms=123")
                );
                assert!(!text.contains("private") && !text.contains("not-a-public-value"));
            }
        }
        assert_eq!(dir.path().read_dir().unwrap().count(), 6);
    }
}
