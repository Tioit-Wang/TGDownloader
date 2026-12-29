//! The queue and player share one authenticated process, never a response inbox.
//! Lock order: metadata -> session. Neither lock is held by the download loop.
use super::*;
use crate::profile::Tuning;
use std::path::Path;

pub(super) static METADATA: Mutex<()> = Mutex::new(());
pub(super) static SESSION: Mutex<Session> = Mutex::new(Session {
    player: None,
    queue: None,
    exclusive: false,
});
pub(super) struct Session {
    pub player: Option<Playing>,
    queue: Option<QueueClient>,
    exclusive: bool,
}
struct QueueClient {
    worker: Worker,
    owner: u64,
    root: PathBuf,
    proxy: String,
    tuning: Tuning,
}
type Connection = (Worker, PathBuf, u64);
const CHANGED: &str = "账号、代理或目录已改变，请先结束原连接";
impl Session {
    pub fn allowed(&self) -> Result<()> {
        if self.exclusive {
            return Err("账号正在交接，请稍后重试");
        }
        Ok(())
    }
    pub fn existing(
        &self,
        owner: u64,
        root: &Path,
        proxy: &str,
    ) -> Result<Option<(Worker, Tuning)>> {
        self.allowed()?;
        if let Some(q) = &self.queue {
            if q.owner != owner || q.root != root || q.proxy != proxy {
                return Err(CHANGED);
            }
            if !q.worker.connected() {
                return Err(NETWORK);
            }
            return Ok(Some((q.worker.fork(), q.tuning)));
        }
        if let Some(p) = &self.player {
            if p.owner != owner || p.root != root || p.proxy != proxy {
                return Err(CHANGED);
            }
            if let Some(w) = p.worker.as_ref().filter(|w| w.connected()) {
                return Ok(Some((w.fork(), p.tuning)));
            }
        }
        Ok(None)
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
            return Err("队列正在执行");
        }
        let current = self.existing(owner, root, proxy)?;
        let worker = match current {
            Some((w, applied)) if applied == tuning => w,
            other => {
                // Transport tuning is immutable. Replace the process only between
                // reads and retain the player's opaque URL, not its previous bytes.
                drop(other);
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
        self.queue = Some(QueueClient {
            worker: worker.fork(),
            owner,
            root: root.into(),
            proxy: proxy.to_owned(),
            tuning,
        });
        Ok((worker, root.into(), owner))
    }
    fn end(&mut self) {
        self.queue = None;
        if let Some(p) = &mut self.player
            && p.worker.as_ref().is_some_and(|w| !w.connected())
        {
            p.worker = None;
            p.block = None;
        }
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
    state.allowed()?;
    if state.queue.is_some() {
        return Err("请先结束下载再注销");
    }
    state.exclusive = true;
    state.player = None;
    Ok(Handoff)
}

#[cfg(test)]
mod tests;
