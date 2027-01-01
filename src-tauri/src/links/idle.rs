//! A wake-up consumes at most one pair of history leases. It never plans work,
//! advances the idle clock or grants permission to download.
use super::{Result, Worker, browse, download, history::Candidate, intake};
use crate::storage::{
    Store,
    dispatch::{Dispatcher, Lease, SHARED, Work},
    volume,
};
use serde_json::Value;
use std::{
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub(crate) mod meter;
use meter::Receipt;
#[cfg(test)]
mod tests;

static BUSY: AtomicBool = AtomicBool::new(false);
struct Running;
impl Drop for Running {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

pub fn kick(app: tauri::AppHandle, account: i64, generation: i64, proxy: String) {
    if !super::cadence::index_allowed() || BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let guard = Running;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        if let Err(reason) = desktop(&app, account, generation, proxy)
            && let Ok(mut d) = SHARED.lock()
            && d.matches_scope(account, generation)
            && d.idle(Instant::now())
        {
            d.warn(reason);
        }
    });
}

// One history frame is limited to 1 MiB. Reserve on the actual catalog volume
// for two pages, their normalized metadata, indexes and the SQLite journal.
const RESERVE: u64 = 8 * 1024 * 1024;
fn desktop(app: &tauri::AppHandle, account: i64, generation: i64, proxy: String) -> Result<()> {
    if !super::cadence::index_allowed() {
        return Err("后台收录已暂停");
    }
    let port = crate::proxy::endpoint(&proxy)?.port();
    let data = crate::workspace::data_dir(app)?;
    let (_, owner, root) = download::context(app)?;
    if owner != account {
        return Err("账号已改变");
    }
    let path = data.join("tasks.db");
    // Never install the dispatcher's TEMP trigger on the application's queue connection.
    let db = Store::open(&path).map_err(|_| "调度数据库不可用")?;
    let (disk, _) = volume::Lease::acquire(&db, &path, RESERVE)?;
    let canonical = Path::new(&root).canonicalize().map_err(|_| volume::LOST)?;
    let check = || {
        // Re-evaluated at claim, before every send (including after debt),
        // and before commit, not just when the idle wake was scheduled.
        if !super::cadence::index_allowed() {
            return Err("后台收录已暂停");
        }
        let (_, user, selected) = download::context(app)?;
        if user != account
            || selected != root
            || Path::new(&root).canonicalize().ok().as_ref() != Some(&canonical)
        {
            return Err("账号或目录已改变");
        }
        disk.check(&db, RESERVE)?;
        check_context(&db, account, generation, port, &canonical)
    };
    let batch = Batch {
        shared: &SHARED,
        db: &db,
        account,
        generation,
        check: &check,
    };
    let mut registration = None;
    let result = batch.run(|lease| {
        let mut worker = browse::with_checked_desktop_worker(
            app,
            proxy.clone(),
            || batch.live(lease),
            |worker, user| {
                if user != account as u64 {
                    return Err("账号已改变");
                }
                batch.live(lease)?;
                registration = Some(browse::register_idle(
                    worker,
                    user,
                    Path::new(&root),
                    &proxy,
                )?);
                Ok(worker.fork())
            },
        )?;
        // Keep the session pinned, not METADATA. A foreground refresh can
        // supersede this snapshot; checked_groups_metered rejects stale pages.
        let groups = batch.groups(lease, &mut worker)?;
        Ok((groups, worker))
    });
    drop(registration);
    result
}

pub(super) fn check_context(
    db: &Store,
    account: i64,
    generation: i64,
    port: u16,
    root: &Path,
) -> Result<()> {
    let default = crate::proxy::endpoint("")?.port();
    let root = root.to_str().ok_or(volume::LOST)?.to_owned();
    let valid = db
        .call(move |c| {
            Ok(c.prepare(
                "SELECT 1 FROM active_accounts a JOIN catalog_roots r ON r.account=a.id
            LEFT JOIN account_proxy p ON p.account=a.id CROSS JOIN login_generation g
            WHERE a.id=? AND g.generation=? AND coalesce(p.port,?)=? AND r.root=?",
            )?
            .exists(rusqlite::params![account, generation, default, port, root])?)
        })
        .map_err(|_| "无法检查账号上下文")?;
    valid.then_some(()).ok_or("账号、代理或目录已改变")
}

trait History: Send {
    fn fork(&self) -> Self;
    fn fetch(
        self,
        batch: &Batch<'_>,
        request: Value,
        received: impl FnOnce(Receipt),
    ) -> Result<Value>;
}
impl History for Worker {
    fn fork(&self) -> Self {
        Worker::fork(self)
    }
    fn fetch(
        mut self,
        batch: &Batch<'_>,
        request: Value,
        received: impl FnOnce(Receipt),
    ) -> Result<Value> {
        let peer = request["peer"].as_str().ok_or("会话 ID 缺失")?.to_owned();
        super::access::history_receipt(&mut self, batch.db, batch.account, &peer, request, received)
    }
}

struct Batch<'a> {
    shared: &'a Mutex<Dispatcher>,
    db: &'a Store,
    account: i64,
    generation: i64,
    check: &'a (dyn Fn() -> Result<()> + Sync),
}

// A dropped callback (including a panic) must not leak an active physical slot.
struct Slot<'a> {
    shared: &'a Mutex<Dispatcher>,
    lease: Lease,
}
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        if let Ok(mut d) = self.shared.lock() {
            d.abandon(&self.lease);
        }
    }
}

const UNAVAILABLE: &str = "调度器不可用";
impl Batch<'_> {
    fn claim(&self, allowed: impl Fn(i64) -> bool) -> Result<Option<Slot<'_>>> {
        (self.check)()?;
        let mut d = self.shared.lock().map_err(|_| UNAVAILABLE)?;
        if !d.matches_scope(self.account, self.generation) {
            return Ok(None);
        }
        let lease = d
            .claim(self.db, Instant::now(), |peer, work| {
                matches!(work, Work::First | Work::Safe | Work::History) && allowed(peer)
            })
            .map_err(|_| UNAVAILABLE)?;
        Ok(lease.map(|lease| Slot {
            shared: self.shared,
            lease,
        }))
    }

    fn live(&self, lease: &Lease) -> Result<()> {
        (self.check)()?;
        let ticket = lease.ticket();
        self.db
            .access_guard(self.account, ticket.peer)
            .map_err(|_| UNAVAILABLE)?;
        if self
            .db
            .sync_paused(self.account, ticket.peer)
            .map_err(|_| UNAVAILABLE)?
            || self
                .db
                .index_paused(self.account, ticket.peer)
                .map_err(|_| UNAVAILABLE)?
            || self
                .db
                .catalog_progress(ticket)
                .map_err(|_| UNAVAILABLE)?
                .next
                != lease.cursor()
            || !self
                .db
                .call(move |c| {
                    Ok(c.prepare(
                        "SELECT 1 FROM tracked_groups WHERE account=? AND peer=?
                    AND removed_at IS NULL AND permission='allowed'",
                    )?
                    .exists([ticket.account, ticket.peer])?)
                })
                .map_err(|_| UNAVAILABLE)?
            || !self.shared.lock().map_err(|_| UNAVAILABLE)?.current(lease)
        {
            return Err("闲时请求已失效");
        }
        Ok(())
    }

    fn before_send(&self, lease: &Lease) -> Result<()> {
        // Retain this lease and dialog cursor across rate debt. Restarting the
        // scan at page one on each tick can starve history indefinitely.
        loop {
            self.live(lease)?;
            if self
                .shared
                .lock()
                .map_err(|_| UNAVAILABLE)?
                .idle_ready(lease, Instant::now())
            {
                return (self.check)();
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn received(&self, receipt: Receipt) {
        if let Ok(mut d) = self.shared.lock() {
            d.idle_metadata(self.account, self.generation, receipt, Instant::now());
        }
    }

    fn groups(&self, lease: &Lease, worker: &mut Worker) -> Result<Vec<Value>> {
        let mut first = true;
        crate::workspace::checked_groups_metered(
            worker,
            self.db,
            self.account,
            || {
                if std::mem::take(&mut first) {
                    self.before_send(lease)
                } else {
                    // Cached slices still require a live lease, never new debt.
                    self.live(lease)
                }
            },
            |receipt| self.received(receipt),
        )
    }

    fn failed(&self, slot: &Slot<'_>) {
        if let Ok(mut d) = self.shared.lock() {
            if d.current(&slot.lease) {
                d.warn("闲时收录暂不可用，将按退避间隔重试");
            }
            if d.failed(self.db, &slot.lease, None, Instant::now())
                .is_err()
                && d.current(&slot.lease)
            {
                d.warn("无法更新闲时收录进度");
            }
        }
    }

    fn run<W: History>(
        &self,
        connect: impl FnOnce(&Lease) -> Result<(Vec<Value>, W)>,
    ) -> Result<()> {
        let Some(first) = self.claim(|_| true)? else {
            return Ok(());
        };
        self.live(&first.lease)?;
        let (dialogs, worker) = connect(&first.lease).inspect_err(|_| self.failed(&first))?;
        self.live(&first.lease)?;
        // Build the lookup outside SHARED: claim can consult it repeatedly for
        // every queued peer. Never trust an alias or a missing protection flag.
        let allowed: std::collections::HashSet<_> = dialogs
            .iter()
            .filter(|g| {
                g["protected"].is_boolean()
                    && matches!(g["kind"].as_str(), Some("channel" | "group" | "supergroup"))
            })
            .filter_map(|g| g["id"].as_str())
            .filter(|id| super::group_id(id).is_ok())
            .filter_map(|id| id.parse::<i64>().ok())
            .collect();
        let permitted = allowed.contains(&first.lease.ticket().peer);
        if permitted {
            // Let the last dialogs charge drain before attempting a second
            // claim. Both lanes still recheck independently at send time.
            self.before_send(&first.lease)?;
        } else {
            self.failed(&first);
        }
        let second = self.claim(|peer| allowed.contains(&peer))?;
        std::thread::scope(|s| {
            if let Some(slot) = second {
                let client = worker.fork();
                s.spawn(move || self.page(slot, client));
            }
            if permitted {
                self.page(first, worker);
            }
        });
        Ok(())
    }

    fn page(&self, slot: Slot<'_>, worker: impl History) {
        let lease = &slot.lease;
        let read = || {
            // Catalog progress is inclusive; the history API expects an exclusive bound.
            let before = lease
                .cursor()
                .map(|n| n.checked_add(1).ok_or("历史游标溢出"))
                .transpose()?;
            let req = Candidate::new(before)?.request(&lease.ticket().peer.to_string());
            self.before_send(lease)?;
            let mut bytes = 0;
            let raw = worker.fetch(self, req, |receipt| {
                self.received(receipt);
                // commit observes adaptive throughput; estimates must not
                // promote a fast link and are already in the shared debt.
                bytes = receipt.measured();
            })?;
            let (page, rows) =
                intake::scanned_page(lease.ticket(), raw, before)?.ok_or("缺少扫描边界")?;
            self.live(lease)?;
            Ok::<_, &'static str>((page, rows, bytes))
        };
        match read() {
            Ok((page, rows, bytes)) => {
                if let Ok(mut d) = self.shared.lock() {
                    if self
                        .db
                        .sync_paused(self.account, lease.ticket().peer)
                        .unwrap_or(true)
                    {
                        return;
                    }
                    let live = d.current(lease);
                    if d.commit(self.db, lease, page, rows, bytes, Instant::now())
                        .is_err()
                        && live
                    {
                        d.warn("闲时收录未提交，已保留上次进度");
                    }
                }
            }
            Err(_) => self.failed(&slot),
        }
    }
}
