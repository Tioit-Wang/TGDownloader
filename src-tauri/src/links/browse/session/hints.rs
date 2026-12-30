//! A passive transport reference, not an active read or a second engine.
use super::*;

pub(super) struct Watch {
    pub(super) client: Client,
    generation: i64,
    token: String,
}

/// Called only inside with_desktop_worker after verification, under METADATA.
/// A fresh token is required for each watch, including same-generation restarts.
pub(crate) fn pin_hints(
    worker: &Worker,
    owner: u64,
    root: &Path,
    proxy: &str,
    generation: i64,
    token: &str,
) -> Result<()> {
    SESSION
        .lock()
        .map_err(|_| "播放器不可用")?
        .pin(worker, owner, root, proxy, generation, token)
}

/// Stop must not wait for a metadata acquisition or cancel any active inbox.
pub(crate) fn release_hints(owner: u64, generation: i64, token: &str) {
    SESSION
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .release_watch(owner, generation, token);
}

impl Session {
    pub(super) fn pin(
        &mut self,
        worker: &Worker,
        owner: u64,
        root: &Path,
        proxy: &str,
        generation: i64,
        token: &str,
    ) -> Result<()> {
        self.allowed()?;
        if token.is_empty() {
            return Err(CHANGED);
        }
        if !worker.connected() {
            return Err(NETWORK);
        }
        let context = self.acquired.as_ref().ok_or(CHANGED)?;
        let tuning = context.applied(owner, root, proxy)?;
        // A failed retune may have left a live stream URL without a transport.
        // Restore its own inbox too, or its direct reconnect will hit our Profile.
        if let Some(player) = &mut self.player {
            if player.owner != owner || player.root != root || player.proxy != proxy {
                return Err(CHANGED);
            }
            if player.worker.is_none() {
                player.worker = Some(worker.fork());
                player.block = None;
                player.tuning = tuning;
            }
        }
        self.hints = Some(Watch {
            client: Client {
                worker: worker.fork(),
                context: self.acquired.take().ok_or(CHANGED)?,
            },
            generation,
            token: token.into(),
        });
        Ok(())
    }

    pub(super) fn release_watch(&mut self, owner: u64, generation: i64, token: &str) {
        if self.hints.as_ref().is_some_and(|watch| {
            watch.client.context.owner == owner
                && watch.generation == generation
                && watch.token == token
        }) {
            self.hints = None;
        }
    }
}
