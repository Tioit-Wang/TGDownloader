//! One desktop budget. Only trusted Rust workers may take leases; IPC can wake
//! the planner, never claim, manufacture completion, or authorize a download.
use super::{
    Error, Result, Store,
    catalog::{Page, Ticket},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

mod backfill;
mod bandwidth;
mod direct;
pub(crate) use direct::{direct, try_direct, warm};
mod planner;
#[cfg(test)]
mod tests;
mod worker;

// Frontend cover jobs share this budget. The engine additionally enforces
// the actual route's AppConfig cap, which may be lower.
const COVER_START: usize = 4;
const COVER_MAX: usize = 5;

pub static SHARED: LazyLock<Mutex<Dispatcher>> =
    LazyLock::new(|| Mutex::new(Dispatcher::new(Instant::now())));

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    P0,
    P1,
    P2,
    P3,
    P4,
    P5,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Work {
    Interact,
    Playback,
    Screen,
    Cover(u64),
    // A prepared thumbnail uses the engine's separate read budget.
    PreparedCover,
    Water,
    Updates,
    Discovery,
    SyncAll,
    First,
    Safe,
    History,
    IdleCover(u64),
    Fingerprint(u64),
}
impl Work {
    pub fn priority(self) -> Priority {
        use Work::*;
        match self {
            Interact | Playback => Priority::P0,
            Screen | Cover(_) | PreparedCover => Priority::P1,
            Water => Priority::P2,
            Updates | Discovery => Priority::P3,
            SyncAll => Priority::P4,
            _ => Priority::P5,
        }
    }
    fn paging(self) -> bool {
        matches!(
            self,
            Self::Screen | Self::Water | Self::SyncAll | Self::First | Self::Safe | Self::History
        )
    }
    fn idle(self) -> bool {
        self.priority() == Priority::P5
    }
    fn cover(self) -> bool {
        matches!(
            self,
            Self::Cover(_) | Self::IdleCover(_) | Self::PreparedCover
        )
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Request {
    peer: i64,
    revision: i64,
    work: Work,
}
#[derive(Debug, Clone)]
pub struct Lease {
    id: u64,
    request: Request,
    generation: i64,
    ticket: Ticket,
    cursor: Option<i32>,
    cancelled: bool,
    started: Instant,
}
impl Lease {
    pub fn work(&self) -> Work {
        self.request.work
    }
    pub fn ticket(&self) -> Ticket {
        self.ticket
    }
    pub fn cursor(&self) -> Option<i32> {
        self.cursor
    }
    pub fn id(&self) -> u64 {
        self.id
    }
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Signal {
    Activity,
    Tick,
    Stop,
}
#[derive(Serialize, Default)]
pub struct Status {
    pub idle: bool,
    pub queued: usize,
    pub running: usize,
    pub cooling: bool,
    pub warning: Option<&'static str>,
}

static NEXT_LEASE: AtomicU64 = AtomicU64::new(1);
pub struct Dispatcher {
    backfill: backfill::Lane,
    bandwidth: bandwidth::Bandwidth,
    scope: Option<(i64, i64)>,
    last: Instant,
    queue: Vec<Request>,
    active: Vec<Lease>,
    direct: direct::Lanes,
    warning: Option<&'static str>,
    retry: HashMap<i64, (Instant, u32)>,
    last_peer: Option<i64>,
    level: u8,
    fast: u8,
    cover_window: usize,
    cover_streak: usize,
    cover_epoch: u64,
}
impl Dispatcher {
    pub(crate) fn matches_scope(&self, account: i64, generation: i64) -> bool {
        self.scope == Some((account, generation))
    }
    pub fn new(now: Instant) -> Self {
        Self {
            backfill: backfill::Lane::default(),
            bandwidth: bandwidth::Bandwidth::default(),
            scope: None,
            last: now,
            queue: vec![],
            active: vec![],
            retry: HashMap::new(),
            direct: direct::Lanes::default(),
            warning: None,
            last_peer: None,
            level: 1,
            fast: 0,
            cover_window: COVER_START,
            cover_streak: 0,
            cover_epoch: 0,
        }
    }
    pub fn idle(&self, now: Instant) -> bool {
        self.scope.is_some() && now.saturating_duration_since(self.last) >= Duration::from_secs(60)
    }
    fn revoke(&mut self, matches: impl Fn(Request) -> bool) {
        // Playback protection and Off also revoke local work, even if the
        // stream ends or the setting changes again before the next chunk.
        if !self.idle_enabled(Instant::now()) {
            self.backfill.cancel();
        }
        self.queue.retain(|r| !matches(*r));
        self.direct.revoke(&matches);
        // Do not reuse the physical slot until the worker acknowledges cancellation.
        for lease in &mut self.active {
            if matches(lease.request) {
                lease.cancelled = true;
            }
        }
    }
    pub(crate) fn warn(&mut self, warning: &'static str) {
        self.warning = Some(warning);
    }
    pub fn cancel(&mut self, peer: i64) {
        self.backfill.cancel();
        self.revoke(|r| r.peer == peer);
    }
    pub fn activity(&mut self, now: Instant) {
        self.backfill.cancel();
        self.last = self.last.max(now);
        self.revoke(|r| r.work.idle());
    }
    pub fn current(&self, lease: &Lease) -> bool {
        self.active.iter().any(|l| {
            l.id == lease.id
                && !l.cancelled
                && l.ticket == lease.ticket
                && l.generation == lease.generation
        })
    }
    fn push(&mut self, r: Request) {
        if !self.queue.contains(&r) && !self.active.iter().any(|l| !l.cancelled && l.request == r) {
            self.queue.push(r);
        }
    }
}

#[tauri::command]
pub async fn idle_dispatch(
    app: tauri::AppHandle,
    account: String,
    generation: i64,
    signal: Signal,
    proxy: String,
) -> std::result::Result<Status, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = account
            .parse::<i64>()
            .ok()
            .filter(|n| *n > 0 && n.to_string() == account)
            .ok_or("账号无效")?;
        if !matches!(signal, Signal::Tick) {
            // Do not wait for an occupied SQLite writer to interrupt a hash.
            let mut d = SHARED.lock().map_err(|_| "调度器不可用")?;
            if d.matches_scope(id, generation) {
                d.activity(Instant::now());
            }
        }
        if matches!(signal, Signal::Tick) && !crate::links::cadence::index_allowed() {
            return Ok(Status::default());
        }
        let path = crate::workspace::data_dir(&app)?.join("tasks.db");
        let db = Store::open(&path).map_err(|_| "调度数据库不可用")?;
        let status = SHARED
            .lock()
            .map_err(|_| "调度器不可用")?
            .signal(&db, id, generation, signal, Instant::now())
            .map_err(|_| "调度状态已变更或读取失败")?;
        if matches!(signal, Signal::Tick)
            && status.idle
            && !status.cooling
            && crate::links::cadence::index_allowed()
        {
            if status.queued > 0 {
                crate::links::idle::kick(app.clone(), id, generation, proxy);
            }
            backfill::kick(app, db, path, id, generation);
        }
        Ok(status)
    })
    .await
    .map_err(|_| "调度异常")?
}
