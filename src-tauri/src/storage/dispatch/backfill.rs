//! A local P5 lane. No network lease, download queue connection, or proxy required.
use super::*;
use crate::storage::{playback::Pressure, volume};
use rusqlite::{ffi, params};
use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
};
use tauri::Manager;

#[cfg(test)]
mod tests;

type Outcome<T> = std::result::Result<T, &'static str>;
const STALE: &str = "闲时索引上下文已改变";
const ERROR: &str = "闲时索引暂不可用，稍后重试";
const RESERVE: u64 = 2 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Lane {
    busy: Option<Arc<AtomicBool>>,
    retry: Option<(i64, i64, Instant)>,
}
impl Lane {
    pub(super) fn cancel(&mut self) {
        if let Some(flag) = &self.busy {
            flag.store(true, Ordering::Release);
        }
    }
}

struct Batch<'a> {
    shared: &'a Mutex<Dispatcher>,
    account: i64,
    generation: i64,
    cancelled: Arc<AtomicBool>,
    result: Outcome<usize>,
}
fn ready(d: &Dispatcher, account: i64, generation: i64, now: Instant) -> bool {
    d.matches_scope(account, generation)
        && d.idle(now)
        && d.idle_enabled(now)
        && d.pressure(now) == Pressure::Clear
        && !d
            .occupants()
            .chain(d.queue.iter().copied())
            .any(|r| matches!(r.work, Work::Interact | Work::Playback))
}
impl<'a> Batch<'a> {
    fn claim(
        shared: &'a Mutex<Dispatcher>,
        account: i64,
        generation: i64,
        now: Instant,
    ) -> Option<Self> {
        let mut d = shared.lock().ok()?;
        if !ready(&d, account, generation, now)
            || d.backfill.busy.is_some()
            || d.backfill
                .retry
                .is_some_and(|(a, g, t)| (a, g) == (account, generation) && now < t)
        {
            return None;
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        d.backfill.busy = Some(cancelled.clone());
        Some(Self {
            shared,
            account,
            generation,
            cancelled,
            result: Err(ERROR),
        })
    }
    fn live(&self) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && self
                .shared
                .lock()
                .is_ok_and(|d| ready(&d, self.account, self.generation, Instant::now()))
    }
    fn run(
        &self,
        db: &Store,
        path: &Path,
        selected: impl Fn() -> Outcome<PathBuf>,
    ) -> Outcome<usize> {
        if !self.live() {
            return Err(STALE);
        }
        let root = selected()?;
        let raw = root.to_str().ok_or(STALE)?;
        let (disk, _) = volume::Lease::acquire(db, path, RESERVE)?;
        install(
            db,
            self.account,
            self.generation,
            &root,
            self.cancelled.clone(),
        )?;
        let next = Cell::new(Instant::now());
        let reason = Cell::new(None);
        let check = || -> Outcome<()> {
            if !self.live() {
                return Err(STALE);
            }
            // Cheap cancellation every chunk. Poll external state at most four
            // times per second; the SQL guards recheck on every write.
            let now = Instant::now();
            if now >= next.get() {
                next.set(now + Duration::from_millis(250));
                if selected()? != root || !valid(db)? {
                    return Err(STALE);
                }
                disk.check(db, RESERVE)?;
            }
            Ok(())
        };
        let done = db.backfill_features(self.account, raw, 2, || {
            if let Err(e) = check() {
                reason.set(Some(e));
                self.cancelled.store(true, Ordering::Release);
            }
            reason.get().is_some()
        });
        match reason.get() {
            Some(e) => Err(e),
            None => done.map_err(|_| ERROR),
        }
    }
}
impl Drop for Batch<'_> {
    fn drop(&mut self) {
        if let Ok(mut d) = self.shared.lock() {
            d.backfill.busy = None;
            let seconds = match self.result {
                Ok(0) => 300,
                Ok(_) | Err(STALE) => 5,
                Err(e) => {
                    if d.matches_scope(self.account, self.generation) && d.warning.is_none() {
                        d.warn(e)
                    }
                    60
                }
            };
            d.backfill.retry = Some((
                self.account,
                self.generation,
                Instant::now() + Duration::from_secs(seconds),
            ));
        }
    }
}

pub(super) fn kick(app: tauri::AppHandle, db: Store, path: PathBuf, account: i64, generation: i64) {
    let Some(mut batch) = Batch::claim(&SHARED, account, generation, Instant::now()) else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        batch.result = batch.run(&db, &path, || {
            if !crate::links::cadence::index_allowed() || app.get_webview_window("main").is_none() {
                return Err(STALE);
            }
            app.state::<crate::workspace::Workspace>()
                .selected()
                .map_err(|_| STALE)
        });
        drop(batch);
    });
}

// Store owns one dedicated thread and connection, both discarded after this
// batch. No pointers to Rust data cross FFI. SQLite asks before committing,
// including when cancellation raced the last check before BEGIN IMMEDIATE.
thread_local! { static FENCE: RefCell<Option<Arc<AtomicBool>>> = const {RefCell::new(None)}; }
unsafe extern "C" fn veto(_: *mut std::ffi::c_void) -> std::ffi::c_int {
    FENCE
        .try_with(|slot| {
            slot.try_borrow().map_or(true, |flag| {
                flag.as_ref().is_none_or(|f| f.load(Ordering::Acquire))
            })
        })
        .unwrap_or(true) as _
}
fn valid(db: &Store) -> Outcome<bool> {
    db.call(|c| Ok(c.prepare("SELECT 1 FROM temp.index_live")?.exists([])?))
        .map_err(|_| ERROR)
}
fn install(
    db: &Store,
    account: i64,
    generation: i64,
    root: &Path,
    cancelled: Arc<AtomicBool>,
) -> Outcome<()> {
    let canonical = root.canonicalize().map_err(|_| volume::LOST)?;
    let raw = root.to_str().ok_or(STALE)?.to_owned();
    db.call(move |c| {
        c.busy_timeout(Duration::from_millis(150))?;
        c.execute_batch("CREATE TEMP TABLE index_scope(account,generation,root,epoch);")?;
        c.execute("INSERT INTO index_scope SELECT r.account,?,w.root,r.epoch FROM catalog_roots r JOIN workspace_roots w USING(account) WHERE r.account=? AND r.root=? AND w.root=?",params![generation,account,canonical.to_str(),raw])?;
        // Untracked legacy receipts remain eligible. Explicitly removed or
        // forbidden peers are skipped, not a permanent barrier at the cursor.
        c.execute_batch("CREATE TEMP VIEW index_access AS
          SELECT t.peer,t.revision,t.permission,t.removed_at,g.revision AS grant_revision,g.enabled,
                 coalesce(d.index_paused,0) AS paused
          FROM tracked_groups t JOIN index_scope USING(account)
          LEFT JOIN tracking_grants g USING(account,peer)
          LEFT JOIN discovery_state d ON d.account=t.account AND d.peer=t.peer
            AND g.enabled=1 AND g.revision=d.grant_revision;
          CREATE TEMP TABLE index_grants AS SELECT * FROM index_access;
          CREATE UNIQUE INDEX temp.index_grants_peer ON index_grants(peer);
          CREATE TEMP VIEW catalog_completed AS SELECT v.* FROM main.catalog_completed v
          WHERE NOT EXISTS(SELECT 1 FROM index_grants g WHERE g.peer=v.peer AND (g.permission!='allowed' OR g.removed_at IS NOT NULL OR g.paused=1));
          CREATE TEMP VIEW index_live AS SELECT 1 FROM index_scope s JOIN active_accounts a ON a.id=s.account
          JOIN catalog_roots r ON r.account=s.account AND r.epoch=s.epoch JOIN workspace_roots w ON w.account=s.account AND w.root=s.root
          JOIN login_generation l ON l.generation=s.generation WHERE (SELECT count(*) FROM active_accounts)=1
          AND EXISTS(SELECT 1 FROM idle_bandwidth WHERE mode!='off')
          AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=s.account AND until_time>unixepoch())
          AND NOT EXISTS(SELECT * FROM index_access EXCEPT SELECT * FROM index_grants)
          AND NOT EXISTS(SELECT * FROM index_grants EXCEPT SELECT * FROM index_access);")?;
        for table in ["video_features","video_sources","video_progress"] {
            c.execute_batch(&format!("CREATE TEMP TRIGGER guard_{table} BEFORE INSERT ON main.{table} WHEN NOT EXISTS(SELECT 1 FROM index_live) BEGIN SELECT RAISE(ABORT,'stale index'); END;"))?;
        }
        FENCE.with(|slot| slot.replace(Some(cancelled)));
        // SAFETY: this Store's worker exclusively owns c; the static callback
        // only reads the worker-local atomic, never accesses SQLite or locks.
        unsafe { ffi::sqlite3_commit_hook(c.handle(),Some(veto),std::ptr::null_mut()); }
        Ok(())
    }).map_err(|_|ERROR)?;
    if valid(db)? { Ok(()) } else { Err(STALE) }
}
