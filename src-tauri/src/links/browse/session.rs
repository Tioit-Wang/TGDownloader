//! Queue, player and idle history share one authenticated process, never an inbox.
//! Lock order: metadata -> session. Neither lock is held by the download loop.
use super::*;
use crate::profile::Tuning;
use std::path::Path;

mod hints;
pub(crate) use hints::{pin_hints, release_hints};

pub(super) static METADATA: Mutex<()> = Mutex::new(());
pub(super) static SESSION: Mutex<Session> = Mutex::new(Session {
    player: None,
    queue: None,
    idle: None,
    readers: None,
    hints: None,
    recent: None,
    acquired: None,
    exclusive: false,
});
pub(super) struct Session {
    pub player: Option<Playing>,
    queue: Option<Client>,
    idle: Option<Client>,
    // One retained transport, one pin per overlapping page or cover batch.
    readers: Option<(Client, usize)>,
    hints: Option<hints::Watch>,
    // Transport only. A new batch must still prove the live dialog and scope.
    recent: Option<(Client, Instant)>,
    // METADATA serializes acquisitions, but close/end may remove the source
    // before the desktop callback registers its already-forked worker.
    acquired: Option<Context>,
    exclusive: bool,
}
struct Client {
    worker: Worker,
    context: Context,
}
struct Context {
    owner: u64,
    root: PathBuf,
    proxy: String,
    tuning: Tuning,
}
type Connection = (Worker, PathBuf, u64);
const CHANGED: &str = "账号、代理或目录已改变，请先结束原连接";
const IDLE_BUSY: &str = "媒体读取进行中，请稍后重试";
impl Context {
    fn new(owner: u64, root: &Path, proxy: &str, tuning: Tuning) -> Self {
        Self {
            owner,
            root: root.into(),
            proxy: proxy.into(),
            tuning,
        }
    }
    fn applied(&self, owner: u64, root: &Path, proxy: &str) -> Result<Tuning> {
        if self.owner != owner || self.root != root || self.proxy != proxy {
            return Err(CHANGED);
        }
        Ok(self.tuning)
    }
}
impl Client {
    fn borrow(&self, owner: u64, root: &Path, proxy: &str) -> Result<(Worker, Tuning)> {
        let tuning = self.context.applied(owner, root, proxy)?;
        if !self.worker.connected() {
            return Err(NETWORK);
        }
        Ok((self.worker.fork(), tuning))
    }
}
impl Session {
    pub fn allowed(&self) -> Result<()> {
        if self.exclusive {
            return Err("账号正在交接，请稍后重试");
        }
        Ok(())
    }
    pub fn existing(
        &mut self,
        owner: u64,
        root: &Path,
        proxy: &str,
    ) -> Result<Option<(Worker, Tuning)>> {
        self.acquired = None;
        let current = self.lookup(owner, root, proxy)?;
        let tuning = current.as_ref().map(|(_, t)| *t).unwrap_or_default();
        self.acquired = Some(Context::new(owner, root, proxy, tuning));
        Ok(current)
    }
    fn lookup(&mut self, owner: u64, root: &Path, proxy: &str) -> Result<Option<(Worker, Tuning)>> {
        self.allowed()?;
        self.prune_disconnected();
        if self.recent.as_ref().is_some_and(|(client, until)| {
            *until <= Instant::now() || client.context.applied(owner, root, proxy).is_err()
        }) {
            self.recent = None;
        }
        if self
            .hints
            .as_ref()
            .is_some_and(|watch| watch.client.context.applied(owner, root, proxy).is_err())
        {
            self.hints = None;
        }
        if let Some(q) = &self.queue {
            return q.borrow(owner, root, proxy).map(Some);
        }
        if let Some(p) = &self.player {
            if p.owner != owner || p.root != root || p.proxy != proxy {
                return Err(CHANGED);
            }
            if let Some(w) = p.worker.as_ref().filter(|w| w.connected()) {
                return Ok(Some((w.fork(), p.tuning)));
            }
        }
        self.idle
            .as_ref()
            .or_else(|| self.readers.as_ref().map(|(client, _)| client))
            .or_else(|| self.hints.as_ref().map(|watch| &watch.client))
            .or_else(|| self.recent.as_ref().map(|(client, _)| client))
            .map(|i| i.borrow(owner, root, proxy))
            .transpose()
    }
    fn handoff(&mut self) -> Result<()> {
        self.allowed()?;
        self.hints = None;
        self.recent = None;
        if self.queue.is_some() {
            return Err("请先结束下载再注销");
        }
        if self.idle.is_some() || self.readers.is_some() {
            return Err(IDLE_BUSY);
        }
        self.exclusive = true;
        self.acquired = None;
        self.player = None;
        Ok(())
    }
    fn start(
        &mut self,
        owner: u64,
        root: &Path,
        proxy: &str,
        tuning: Tuning,
        launch: impl FnOnce() -> Result<Connection>,
    ) -> Result<Connection> {
        self.allowed()?;
        if self.queue.is_some() {
            return Err("正在下载，请稍后重试");
        }
        let current = self.lookup(owner, root, proxy)?;
        let worker = match current {
            Some((w, applied)) if applied == tuning => w,
            _ if self.idle.is_some() || self.readers.is_some() => return Err(IDLE_BUSY),
            other => {
                // Transport tuning is immutable. Replace the process only between
                // reads and retain the player's opaque URL, not its previous bytes.
                drop(other);
                self.hints = None;
                self.recent = None;
                if let Some(p) = &mut self.player {
                    p.worker = None;
                    p.block = None;
                }
                let (w, path, account) = launch()?;
                if owner != account || root != path {
                    return Err(CHANGED);
                }
                if let Some(p) = &mut self.player {
                    p.worker = Some(w.fork());
                    p.tuning = tuning;
                }
                w
            }
        };
        self.queue = Some(Client {
            worker: worker.fork(),
            context: Context::new(owner, root, proxy, tuning),
        });
        Ok((worker, root.into(), owner))
    }
    fn end(&mut self) {
        self.queue = None;
        self.prune_disconnected();
    }
    fn prune_disconnected(&mut self) {
        if self
            .recent
            .as_ref()
            .is_some_and(|(c, _)| !c.worker.connected())
        {
            self.recent = None;
        }
        if self
            .hints
            .as_ref()
            .is_some_and(|watch| !watch.client.worker.connected())
        {
            self.hints = None;
        }
        if let Some(p) = &mut self.player
            && p.worker.as_ref().is_some_and(|w| !w.connected())
        {
            p.worker = None;
            p.block = None;
        }
    }
}

/// Pin a verified worker before releasing METADATA. Keep the pin until all
/// response inboxes are gone, even when a queue/player/idle owner has exited.
#[must_use]
pub(super) struct ReadGuard<'a>(&'a Mutex<Session>);
impl<'a> ReadGuard<'a> {
    pub(super) fn register(
        session: &'a Mutex<Session>,
        worker: &Worker,
        owner: u64,
        root: &Path,
        proxy: &str,
    ) -> Result<Self> {
        let mut state = session.lock().map_err(|_| "播放器不可用")?;
        state.allowed()?;
        if !worker.connected() {
            return Err(NETWORK);
        }
        let context = state.acquired.take().ok_or(CHANGED)?;
        context.applied(owner, root, proxy)?;
        Self::pin(session, &mut state, worker, context)
    }

    // Playback already owns a validated transport. Pin it while SESSION is
    // unlocked, without consuming a concurrent metadata acquisition snapshot.
    pub(super) fn playback(
        session: &'a Mutex<Session>,
        state: &mut Session,
        id: i64,
    ) -> Result<(Self, Worker)> {
        state.allowed()?;
        let player = state
            .player
            .as_ref()
            .filter(|p| p.id == id)
            .ok_or(CHANGED)?;
        let worker = player
            .worker
            .as_ref()
            .filter(|w| w.connected())
            .ok_or(NETWORK)?
            .fork();
        let context = Context::new(player.owner, &player.root, &player.proxy, player.tuning);
        let guard = Self::pin(session, state, &worker, context)?;
        Ok((guard, worker))
    }

    fn pin(
        session: &'a Mutex<Session>,
        state: &mut Session,
        worker: &Worker,
        context: Context,
    ) -> Result<Self> {
        if let Some((client, count)) = &mut state.readers {
            if client
                .context
                .applied(context.owner, &context.root, &context.proxy)?
                != context.tuning
                || !client.worker.connected()
            {
                return Err(CHANGED);
            }
            *count += 1;
        } else {
            state.readers = Some((
                Client {
                    worker: worker.fork(),
                    context,
                },
                1,
            ));
        }
        Ok(Self(session))
    }
}
impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, n)) = &mut state.readers {
            *n -= 1;
            if *n == 0 {
                state.readers = None
            }
        }
    }
}

/// The caller holds METADATA from desktop acquisition through registration.
/// Only the successful guard can clear this slot; never replace a live guard.
#[must_use]
pub(crate) struct IdleGuard<'a>(&'a Mutex<Session>);
pub(crate) type IdleRegistration = IdleGuard<'static>;

pub(crate) fn register_idle(
    worker: &Worker,
    owner: u64,
    root: &Path,
    proxy: &str,
) -> Result<IdleRegistration> {
    IdleGuard::register(&SESSION, worker, owner, root, proxy)
}

impl<'a> IdleGuard<'a> {
    fn register(
        session: &'a Mutex<Session>,
        worker: &Worker,
        owner: u64,
        root: &Path,
        proxy: &str,
    ) -> Result<Self> {
        let mut state = session.lock().map_err(|_| "播放器不可用")?;
        let current = state.lookup(owner, root, proxy)?;
        if state.idle.is_some() {
            return Err(IDLE_BUSY);
        }
        if !worker.connected() || (state.player.is_some() && current.is_none()) {
            return Err(NETWORK);
        }
        // Only a successful desktop acquisition can supply this snapshot. In
        // particular, a vanished non-default source is not a fresh connection.
        let context = state.acquired.as_ref().ok_or(CHANGED)?;
        let tuning = context.applied(owner, root, proxy)?;
        if current.is_some_and(|(_, applied)| applied != tuning) {
            return Err(IDLE_BUSY);
        }
        state.idle = Some(Client {
            worker: worker.fork(),
            context: state.acquired.take().ok_or(CHANGED)?,
        });
        Ok(Self(session))
    }
}

impl Drop for IdleGuard<'_> {
    fn drop(&mut self) {
        // Even on unwind, release just our fork without clearing lock poison.
        self.0.lock().unwrap_or_else(|e| e.into_inner()).idle = None;
    }
}

// The run_queue mutex ensures at most one queue lease, including retry delays.
pub(crate) struct QueueLease;
impl QueueLease {
    pub fn connect(
        &self,
        owner: u64,
        root: &Path,
        proxy: &str,
        tuning: Tuning,
        launch: impl FnOnce() -> Result<Connection>,
    ) -> Result<Connection> {
        let _meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
        SESSION
            .lock()
            .map_err(|_| "播放器不可用")?
            .start(owner, root, proxy, tuning, launch)
    }
    pub fn release(&self) {
        if let Ok(mut state) = SESSION.lock() {
            state.end();
        }
    }
}
impl Drop for QueueLease {
    fn drop(&mut self) {
        self.release();
    }
}

// Legacy standalone operations acquire their own Profile. Drop only a
// passive pin and serialize acquisition with the watch; a live download,
// player or reader must retain its original lock and inbox.
pub(crate) fn standalone<T>(acquire: impl FnOnce() -> Result<T>) -> Result<T> {
    let _meta = METADATA.lock().map_err(|_| IDLE_BUSY)?;
    standalone_in(&SESSION, acquire)
}
fn standalone_in<T>(session: &Mutex<Session>, acquire: impl FnOnce() -> Result<T>) -> Result<T> {
    {
        let mut state = session.lock().map_err(|_| IDLE_BUSY)?;
        state.allowed()?;
        state.hints = None;
        state.recent = None;
    }
    acquire()
}

pub(crate) struct Handoff;
impl Drop for Handoff {
    fn drop(&mut self) {
        if let Ok(mut s) = SESSION.lock() {
            s.exclusive = false;
        }
    }
}
pub(crate) fn begin_handoff() -> Result<Handoff> {
    let _meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
    let mut state = SESSION.lock().map_err(|_| "播放器不可用")?;
    state.handoff()?;
    Ok(Handoff)
}

#[cfg(test)]
mod tests;

mod recent;
pub(crate) use recent::{release_browse, retain_browse};
