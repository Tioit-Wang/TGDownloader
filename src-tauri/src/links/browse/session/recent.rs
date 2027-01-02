//! Passive, time-bounded transport reuse between foreground head and image
//! operations. This never grants access, starts a request or owns an inbox with
//! pending work. An exclusive profile operation may retire it immediately.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

const TTL: Duration = Duration::from_secs(30);
static REAPER: AtomicBool = AtomicBool::new(false);

impl Session {
    pub(super) fn retain_recent(
        &mut self,
        worker: &Worker,
        owner: u64,
        root: &Path,
        proxy: &str,
        now: Instant,
    ) -> bool {
        if self.exclusive
            || !worker.connected()
            || self.player.is_some()
            || self.queue.is_some()
            || self.idle.is_some()
            || self.hints.is_some()
        {
            return false;
        }
        // Either the caller still owns METADATA, or it still has a ReadGuard.
        let context = if let Some((client, _)) = &self.readers {
            if client.worker.transport_epoch() != worker.transport_epoch() {
                return false;
            }
            &client.context
        } else if let Some(context) = &self.acquired {
            context
        } else {
            return false;
        };
        let Ok(tuning) = context.applied(owner, root, proxy) else {
            return false;
        };
        self.recent = Some((
            Client {
                worker: worker.fork(),
                context: Context::new(owner, root, proxy, tuning),
            },
            now + TTL,
        ));
        true
    }
    pub(in crate::links::browse) fn retire_recent(&mut self) {
        self.recent = None;
    }
}

pub(crate) fn retain_browse(worker: &Worker, owner: u64, root: &Path, proxy: &str) {
    let Ok(mut state) = SESSION.lock() else {
        return;
    };
    if !state.retain_recent(worker, owner, root, proxy, Instant::now())
        || REAPER.swap(true, Ordering::AcqRel)
    {
        return;
    }
    if std::thread::Builder::new()
        .name("cover-expiry".into())
        .spawn(|| {
            loop {
                let mut state = SESSION.lock().unwrap_or_else(|e| e.into_inner());
                let delay = state
                    .recent
                    .as_ref()
                    .map(|(_, until)| until.saturating_duration_since(Instant::now()))
                    .unwrap_or_default();
                if delay.is_zero() {
                    state.retire_recent();
                    REAPER.store(false, Ordering::Release);
                    return;
                }
                drop(state);
                std::thread::sleep(delay);
            }
        })
        .is_err()
    {
        state.retire_recent();
        REAPER.store(false, Ordering::Release);
    }
}

pub(crate) fn release_browse() {
    if let Ok(mut state) = SESSION.lock() {
        state.retire_recent();
    }
}
