//! One reader per engine. Each client receives only its own responses, even
//! while another client is waiting on a long download or processing a receipt.
use super::*;
use std::sync::{Arc, Mutex};

// Limit queued progress samples separately from the at-most-16 outstanding
// terminals. A stalled client must not block the shared stdout reader.
#[derive(Clone)]
pub(super) struct Inbox {
    tx: mpsc::Sender<Result<Event>>,
    progress: Arc<std::sync::atomic::AtomicUsize>,
}
impl Inbox {
    pub(super) fn new() -> (Self, Receiver<Result<Event>>) {
        let (tx, rx) = mpsc::channel();
        (
            Self {
                tx,
                progress: Default::default(),
            },
            rx,
        )
    }
    pub(super) fn consumed(&self) {
        self.progress
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
    fn deliver(&self, event: Event) {
        use std::sync::atomic::Ordering::Relaxed;
        if event.kind == Kind::Progress {
            if self.progress.load(Relaxed) >= 16 {
                return;
            }
            self.progress.fetch_add(1, Relaxed);
        }
        let _ = self.tx.send(Ok(event));
    }
}
#[derive(Default)]
struct Routes {
    seq: u64,
    active: BTreeMap<u64, (Inbox, crate::journal::Event, Instant)>,
    failure: Option<Failure>,
}
#[derive(Clone, Default)]
pub(super) struct Router(Arc<Mutex<Routes>>);

impl Router {
    pub(super) fn submit(
        &self,
        tx: &SyncSender<Vec<u8>>,
        epoch: &str,
        command: Value,
        inbox: &Inbox,
    ) -> Result<u64> {
        // Allocation and enqueue are one critical section: upstream rejects
        // non-increasing IDs even when two clients submit concurrently.
        let mut state = self.0.lock().map_err(|_| Failure::Disconnected)?;
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if state.active.len() >= 16 || (state.active.len() >= 15 && command["op"] != "cancel") {
            return Err(Failure::Busy);
        }
        let id = state.seq.checked_add(1).ok_or(Failure::Protocol)?;
        let event = crate::journal::Event::command(&command);
        write(tx, json!({"v":2,"epoch":epoch,"id":id,"request":command}))?;
        state.seq = id;
        state
            .active
            .insert(id, (inbox.clone(), event, Instant::now()));
        Ok(id)
    }

    pub(super) fn route(&self, mut frame: Value) -> Result<()> {
        let id = frame["id"].as_u64().ok_or(Failure::Protocol)?;
        let kind = match frame["event"].as_str() {
            Some("progress") => Kind::Progress,
            Some("result") => Kind::Result,
            Some("error") if frame["data"].is_string() => Kind::Error,
            _ => return Err(Failure::Protocol),
        };
        let progress = kind == Kind::Progress;
        let (inbox, event, started) = {
            let mut state = self.0.lock().map_err(|_| Failure::Disconnected)?;
            if progress {
                state.active.get(&id).cloned()
            } else {
                state.active.remove(&id)
            }
            .ok_or(Failure::Protocol)?
        };
        if !progress {
            event.finish(
                started,
                (kind == Kind::Error).then(|| frame["data"].as_str().unwrap_or_default()),
            );
        }
        inbox.deliver(Event {
            id,
            kind,
            data: frame["data"].take(),
        });
        Ok(())
    }
    pub(super) fn fail(&self, error: Failure) {
        if let Ok(mut state) = self.0.lock() {
            if state.failure.is_some() {
                return;
            }
            state.failure = Some(error.clone());
            if !state.active.is_empty() || error != Failure::Disconnected {
                crate::journal::Event::Transport.failed(&error, 0);
            }
            for (_, (inbox, event, started)) in std::mem::take(&mut state.active) {
                event.failed(&error, started.elapsed().as_millis());
                let _ = inbox.tx.send(Err(error.clone()));
            }
        }
    }
    pub(super) fn failure(&self) -> Option<Failure> {
        self.0
            .lock()
            .map(|s| s.failure.clone())
            .unwrap_or(Some(Failure::Disconnected))
    }
}
