//! Playback samples use the dispatcher's monotonic clock, never browser wall time.
use super::speed::Scope;
use super::{Store, dispatch::SHARED};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

pub(super) const SCHEMA: &str = "CREATE TABLE idle_bandwidth(
    id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('auto','unlimited','custom','off')),
    kib INTEGER NOT NULL CHECK(kib BETWEEN 0 AND 102400 AND (mode!='custom' OR kib>0))
) STRICT; INSERT INTO idle_bandwidth VALUES(1,'auto',512);";

type Outcome<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "闲时速度设置无效";
const BUSY: &str = "调度器不可用";

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Connecting,
    Waiting,
    Playing,
    Ended,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub(super) session: String,
    pub(super) seq: u64,
    pub(super) phase: Phase,
    pub(super) buffered: f64,
    // Optional target buffer seconds; absent samples use the 8s default.
    #[serde(default)]
    pub(super) reserve: Option<f64>,
}
struct Stream {
    seq: u64,
    last: Instant,
    enough: Option<Instant>,
    target: f64,
    scope: Option<Arc<Scope>>,
}
const DEFAULT_RESERVE: f64 = 8.0;
const MAX_RESERVE: f64 = 512.0;
#[derive(Default)]
pub(super) struct Streams {
    active: HashMap<String, Stream>,
    // Retain terminal ids for this process: even an out-of-order first callback
    // after an unmount must never resurrect a retired player.
    ended: HashSet<String>,
}
const HEARTBEAT: Duration = Duration::from_secs(5);
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Pressure {
    Clear,
    Protect,
    Stable,
}
impl Pressure {
    pub(super) fn cap(self) -> usize {
        match self {
            Self::Clear => 0,
            Self::Protect => 128 * 1024,
            Self::Stable => 1024 * 1024,
        }
    }
}
impl Streams {
    pub(super) fn report(&mut self, sample: Sample, now: Instant) -> Outcome<()> {
        let Sample {
            session,
            seq,
            phase,
            buffered,
            reserve,
        } = sample;
        let target = reserve.unwrap_or(DEFAULT_RESERVE);
        if session.trim().is_empty()
            || session.len() > 128
            || seq > 9_007_199_254_740_991
            || !buffered.is_finite()
            || buffered < 0.0
            || !target.is_finite()
            || !(0.0..=MAX_RESERVE).contains(&target)
        {
            return Err("播放采样无效");
        }
        let prev = self.active.get(&session);
        if self.ended.contains(&session) || prev.is_some_and(|p| p.seq >= seq) {
            return Ok(());
        }
        if phase == Phase::Ended {
            self.active.remove(&session);
            self.ended.insert(session);
        } else {
            let enough = (phase == Phase::Playing && buffered >= target).then(|| {
                prev.filter(|p| {
                    now.saturating_duration_since(p.last) <= HEARTBEAT && p.target == target
                })
                .and_then(|p| p.enough)
                .unwrap_or(now)
            });
            let scope = prev.and_then(|p| p.scope.clone());
            self.active.insert(
                session,
                Stream {
                    seq,
                    last: now,
                    enough,
                    target,
                    scope,
                },
            );
        }
        Ok(())
    }
    pub(super) fn bind(&mut self, session: &str, scope: Arc<Scope>) {
        if let Some(stream) = self.active.get_mut(session) {
            stream.scope.get_or_insert(scope);
        }
    }
    pub(super) fn playing_in(&self, scope: &Scope, now: Instant) -> bool {
        self.active.values().any(|p| {
            p.scope.as_deref() == Some(scope)
                && p.last <= now
                && now.duration_since(p.last) < HEARTBEAT
        })
    }
    pub(super) fn pressure(&self, now: Instant) -> Pressure {
        if self.active.is_empty() {
            Pressure::Clear
        } else if self.active.values().all(|p| {
            now.saturating_duration_since(p.last) <= HEARTBEAT
                && p.enough.is_some_and(|start| {
                    p.last.saturating_duration_since(start) >= Duration::from_secs(3)
                })
        }) {
            Pressure::Stable
        } else {
            Pressure::Protect
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Auto,
    Unlimited,
    Custom,
    Off,
}
#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    pub(super) mode: Mode,
    pub(super) kib: u32,
}
impl Default for Limit {
    fn default() -> Self {
        Self {
            mode: Mode::Auto,
            kib: 512,
        }
    }
}
impl Store {
    pub(super) fn idle_bandwidth(&self) -> super::Result<Limit> {
        self.call(|c| {
            Ok(c.query_row(
                "SELECT mode,kib FROM idle_bandwidth WHERE id=1",
                [],
                |row| {
                    let mode = match row.get::<_, String>(0)?.as_str() {
                        "auto" => Mode::Auto,
                        "unlimited" => Mode::Unlimited,
                        "custom" => Mode::Custom,
                        "off" => Mode::Off,
                        _ => return Err(rusqlite::Error::InvalidQuery),
                    };
                    Ok(Limit {
                        mode,
                        kib: row.get(1)?,
                    })
                },
            )?)
        })
    }
    pub(super) fn save_idle_bandwidth(&self, limit: Limit) -> Outcome<()> {
        if limit.kib > 102400 || limit.mode == Mode::Custom && limit.kib == 0 {
            return Err(INVALID);
        }
        let mode = match limit.mode {
            Mode::Auto => "auto",
            Mode::Unlimited => "unlimited",
            Mode::Custom => "custom",
            Mode::Off => "off",
        };
        self.call(move |c| {
            Ok(c.execute(
                "UPDATE idle_bandwidth SET mode=?,kib=? WHERE id=1",
                rusqlite::params![mode, limit.kib],
            )?)
        })
        .ok()
        .filter(|n| *n == 1)
        .map(|_| ())
        .ok_or("无法保存闲时速度")
    }
}

pub(crate) fn download_cap() -> usize {
    SHARED
        .lock()
        .map(|d| d.pressure(Instant::now()))
        .unwrap_or(Pressure::Protect)
        .cap()
}
#[tauri::command]
pub async fn report_playback(app: tauri::AppHandle, sample: Sample) -> Outcome<()> {
    // Never delay protection or end behind catalog I/O. Only the initial
    // connecting signal may bind this id; heartbeats cannot move it to a
    // different workspace. A late bind after end finds no active stream.
    let bind =
        (sample.phase == Phase::Connecting && sample.seq == 1).then(|| sample.session.clone());
    SHARED
        .lock()
        .map_err(|_| BUSY)?
        .report(sample, Instant::now())?;
    if let Some(session) = bind {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Ok((db, account, root)) = crate::links::download::context(&app)
                && let Some(scope) = db.traffic_scope(account, &root)
                && let Ok(mut d) = SHARED.lock()
            {
                d.bind_stream(&session, scope);
            }
        })
        .await;
    }
    Ok(())
}
async fn settings(app: tauri::AppHandle, change: Option<Limit>) -> Outcome<Limit> {
    tauri::async_runtime::spawn_blocking(move || {
        let db =
            Store::open(&crate::workspace::data_dir(&app)?.join("tasks.db")).map_err(|_| BUSY)?;
        let mut d = SHARED.lock().map_err(|_| BUSY)?;
        let limit = if let Some(limit) = change {
            db.save_idle_bandwidth(limit)?;
            limit
        } else {
            db.idle_bandwidth().map_err(|_| BUSY)?
        };
        d.configure(limit, Instant::now());
        Ok(limit)
    })
    .await
    .map_err(|_| BUSY)?
}
#[tauri::command]
pub async fn idle_limit(app: tauri::AppHandle) -> Outcome<Limit> {
    settings(app, None).await
}
#[tauri::command]
pub async fn set_idle_limit(app: tauri::AppHandle, limit: Limit) -> Outcome<Limit> {
    settings(app, Some(limit)).await
}
