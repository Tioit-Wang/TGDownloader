//! One native owner of update deadlines. The clock cannot claim queue tasks.
use super::{Result, discovery::watch, download};
use crate::storage::{
    Store,
    cadence::{Group, Scope, Settings},
    dispatch::{self, Signal},
};
use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

mod clock;
mod page;
#[cfg(test)]
mod tests;
const STALE: &str = "更新范围已改变，请重新打开群组";
const INDEX: u8 = 1;
const COVER: u8 = 2;
const SUBSCRIPTION: u8 = 4;
const STOPPED: u8 = 8;
const BACKGROUND: u8 = 16;
const READY: u8 = 32;
static MODE: AtomicU8 = AtomicU8::new(BACKGROUND);
static STARTED: AtomicBool = AtomicBool::new(false);
static POLICY: Mutex<()> = Mutex::new(());
// discovery_hints registers synchronously on its first poll. Never let that
// registration race past shutdown's stop_all, or hold a lock across an await.
static WATCH_START: Mutex<()> = Mutex::new(());
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
static FOCUS: Mutex<Option<(Scope, Focus)>> = Mutex::new(None);

fn bits(s: Settings) -> u8 {
    u8::from(s.index) * INDEX | u8::from(s.cover) * COVER | u8::from(s.subscription) * SUBSCRIPTION
}
fn enabled(mode: u8, item: u8) -> bool {
    mode & (READY | STOPPED) == READY && (mode & BACKGROUND == 0 || mode & item != 0)
}
pub fn running() -> bool {
    MODE.load(SeqCst) & (READY | STOPPED) == READY
}
pub fn index_allowed() -> bool {
    enabled(MODE.load(SeqCst), INDEX)
}
pub fn cover_allowed() -> bool {
    enabled(MODE.load(SeqCst), COVER)
}
pub fn subscription_allowed() -> bool {
    enabled(MODE.load(SeqCst), SUBSCRIPTION)
}
fn background() -> bool {
    MODE.load(SeqCst) & BACKGROUND != 0
}
pub fn set_background(hidden: bool) {
    let old = if hidden {
        MODE.fetch_or(BACKGROUND, SeqCst)
    } else {
        MODE.fetch_and(!BACKGROUND, SeqCst)
    };
    if (old & BACKGROUND != 0) != hidden {
        if hidden && let Ok(mut d) = dispatch::SHARED.lock() {
            d.revoke_disabled_idle();
        }
        WAKE.notify_one();
    }
}
fn policy(app: &AppHandle, settings: Option<Settings>) -> Result<Settings> {
    let _lock = POLICY.lock().map_err(|_| STALE)?;
    let db = Store::open(&crate::workspace::data_dir(app)?.join("tasks.db")).map_err(|_| STALE)?;
    let saved = db.tray_policy(settings).map_err(|_| "无法读写托盘设置")?;
    let _ = MODE.try_update(SeqCst, SeqCst, |m| {
        Some((m & (STOPPED | BACKGROUND)) | READY | bits(saved))
    });
    if background()
        && let Ok(mut d) = dispatch::SHARED.lock()
    {
        d.revoke_disabled_idle();
    }
    WAKE.notify_one();
    Ok(saved)
}
#[tauri::command]
pub async fn cadence_settings(app: AppHandle, settings: Option<Settings>) -> Result<Settings> {
    tauri::async_runtime::spawn_blocking(move || policy(&app, settings))
        .await
        .map_err(|_| STALE)?
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Focus {
    peer: i64,
    visit: Option<String>,
    manual: bool,
    serial: u64,
}
fn focus(scope: Scope) -> Option<Focus> {
    let guard = FOCUS.lock().ok()?;
    let (owner, f) = guard.as_ref()?;
    (*owner == scope && !background()).then(|| f.clone())
}
#[tauri::command]
pub async fn cadence_focus(
    app: AppHandle,
    account: String,
    generation: i64,
    peer: Option<String>,
    visit: Option<String>,
    manual: bool,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        if peer.is_none() {
            // A close never needs a mounted disk or an active login.
            let mut active = FOCUS.lock().map_err(|_| STALE)?;
            if active.as_ref().is_some_and(|(s, _)| {
                s.account.to_string() == account && s.generation == generation
            }) {
                *active = None;
            }
        } else if let Some(peer) = peer {
            super::group_id(&peer)?;
            let peer = peer.parse::<i64>().map_err(|_| STALE)?;
            let state = snapshot(&app)?;
            let s = state.scope;
            if s.account.to_string() != account || s.generation != generation || !running() {
                return Err(STALE);
            }
            let (login, _, epoch) =
                state
                    .db
                    .browse_scope(s.account, peer, visit.as_deref(), false)?;
            if (login, epoch) != (generation, s.epoch) {
                return Err(STALE);
            }
            let serial = getrandom::u64().map_err(|_| STALE)?;
            let mut active = FOCUS.lock().map_err(|_| STALE)?;
            if !running() {
                return Err(STALE);
            }
            *active = Some((
                s,
                Focus {
                    peer,
                    visit,
                    manual,
                    serial,
                },
            ));
        }
        WAKE.notify_one();
        Ok(())
    })
    .await
    .map_err(|_| STALE)?
}
struct Snapshot {
    db: Arc<Store>,
    scope: Scope,
    root: String,
    cooling: bool,
    groups: Vec<Group>,
}
impl Scope {
    fn proxy(self) -> String {
        format!("127.0.0.1:{}", self.port)
    }
    fn event(self, peer: i64) -> serde_json::Value {
        serde_json::json!({"account":self.account.to_string(),"generation":self.generation,"peer":peer.to_string()})
    }
}
fn snapshot(app: &AppHandle) -> Result<Snapshot> {
    let (db, owner, root) = download::context(app)?;
    let canonical = Path::new(&root)
        .canonicalize()
        .map_err(|_| STALE)?
        .into_os_string()
        .into_string()
        .map_err(|_| STALE)?;
    let (scope, cooling, groups) = db
        .cadence_groups(owner, canonical, crate::proxy::endpoint("")?.port())
        .map_err(|_| STALE)?;
    Ok(Snapshot {
        db,
        scope,
        root,
        cooling,
        groups,
    })
}

pub fn start(app: AppHandle) -> std::io::Result<()> {
    if STARTED.swap(true, SeqCst) {
        return Ok(());
    }
    policy(&app, None).map_err(std::io::Error::other)?;
    tauri::async_runtime::spawn(run(app));
    Ok(())
}
pub fn shutdown() {
    if MODE.fetch_or(STOPPED, SeqCst) & STOPPED != 0 {
        return;
    }
    WAKE.notify_one();
    if let Ok(mut f) = FOCUS.lock() {
        *f = None;
    }
    if let Ok(mut d) = dispatch::SHARED.lock() {
        d.activity(Instant::now());
    }
    let _registration = WATCH_START.lock().unwrap_or_else(|e| e.into_inner());
    watch::stop_all();
    // Both cursors are committed with their page, never from a late exit callback.
}

async fn pause(ms: u64) {
    tokio::select! { _=WAKE.notified()=>{}, _=tokio::time::sleep(Duration::from_millis(ms))=>{} }
}
async fn run(app: AppHandle) {
    let mut clock = clock::Clock::default();
    let start = Instant::now();
    let now = || start.elapsed().as_millis() as u64;
    let mut next_idle = 0;
    let mut next_hint = 0;
    let mut backoff = 2_000;
    let mut watch_scope = None;
    let mut cover_pos = 0usize;
    let mut token = String::new();
    while running() {
        let a = app.clone();
        let Ok(Ok(mut state)) = tauri::async_runtime::spawn_blocking(move || snapshot(&a)).await
        else {
            if watch_scope.take().is_some() {
                watch::stop_all();
            }
            pause(2_000).await;
            continue;
        };
        if !running() {
            break;
        }
        let scope = state.scope;
        let eligible = !state.cooling && state.groups.iter().any(|g| g.grant.is_some());
        if watch_scope != eligible.then_some(scope) {
            watch::stop_all();
            watch_scope = None;
            if eligible && let (Ok(a), Ok(b)) = (getrandom::u64(), getrandom::u64()) {
                token = format!(
                    "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
                    a >> 32,
                    (a >> 16) & 0xffff,
                    a & 0xffff,
                    b >> 48,
                    b & 0xffffffffffff
                );
                watch_scope = Some(scope);
                next_hint = 0;
                backoff = 2_000;
            }
        }
        // A native tick is only a wakeup. The shared dispatcher owns the
        // 60s activity/pressure gates. Do not turn a stopped UI scope back on.
        if background() && !state.cooling && now() >= next_idle {
            next_idle = now() + 2_000;
            if let Ok(mut d) = dispatch::SHARED.lock()
                && d.matches_scope(scope.account, scope.generation)
                && d.idle(Instant::now())
            {
                if index_allowed()
                    && let Ok(status) = d.signal(
                        &state.db,
                        scope.account,
                        scope.generation,
                        Signal::Tick,
                        Instant::now(),
                    )
                    && status.idle
                    && !status.cooling
                    && status.queued > 0
                {
                    super::idle::kick(app.clone(), scope.account, scope.generation, scope.proxy());
                }
                drop(d);
                if cover_allowed() {
                    let peers: Vec<_> = state
                        .groups
                        .iter()
                        .filter(|g| !g.removed && !g.index_paused)
                        .collect();
                    if !peers.is_empty() {
                        let peer = peers[cover_pos % peers.len()].peer;
                        cover_pos = cover_pos.wrapping_add(1);
                        if !state.db.sync_paused(scope.account, peer).unwrap_or(true)
                            && cover_allowed()
                        {
                            let _ = app.emit_to("main", "cadence-cover", scope.event(peer));
                        }
                    }
                }
            }
        }
        clock.sync(scope, std::mem::take(&mut state.groups), focus(scope));
        if watch_scope.is_some() && now() >= next_hint && running() {
            let mut hints = std::pin::pin!(watch::discovery_hints(
                app.clone(),
                scope.account.to_string(),
                scope.generation,
                scope.proxy(),
                token.clone(),
                false,
            ));
            match std::future::poll_fn(|cx| {
                let _registration = WATCH_START.lock().unwrap_or_else(|e| e.into_inner());
                if !running() {
                    return std::task::Poll::Ready(Err(STALE));
                }
                hints.as_mut().poll(cx)
            })
            .await
            {
                Ok(peers) => {
                    backoff = 2_000;
                    for peer in peers {
                        if let Ok(peer) = peer.parse() {
                            clock.hint(peer);
                        }
                    }
                }
                Err(_) => backoff = (backoff * 2).min(60_000),
            }
            next_hint = now() + backoff;
        }
        if !running() {
            break;
        }
        let Some(req) = clock.next(now(), state.cooling, running(), index_allowed()) else {
            pause(1_000).await;
            continue;
        };
        let a = app.clone();
        let request = req.clone();
        let result = tauri::async_runtime::spawn_blocking(move || page::run(&a, &state, &request))
            .await
            .unwrap_or(Err(STALE));
        if !running() {
            break;
        }
        if let Ok(Some(_)) = result {
            let _ = app.emit_to("main", "cadence-committed", scope.event(req.group.peer));
        }
        clock.finish(&req, now(), result);
        pause(350).await;
    }
    watch::stop_all();
}

#[tauri::command]
pub async fn cadence_head(
    app: AppHandle,
    peer: String,
    proxy: String,
    visit: Option<String>,
    force: bool,
) -> Result<serde_json::Value> {
    use tauri::Manager;
    // WebView2 can resume before a resize/focus notification reaches the shell.
    // Reconcile native visibility, but never synthesize a group focus or grant.
    let window = app.get_webview_window("main").ok_or(STALE)?;
    let hidden =
        !window.is_visible().map_err(|_| STALE)? || window.is_minimized().map_err(|_| STALE)?;
    set_background(hidden);
    if hidden {
        return Err("窗口处于后台");
    }
    let result =
        tauri::async_runtime::spawn_blocking(move || page::head(app, peer, proxy, visit, force))
            .await
            .map_err(|_| STALE)?;
    match result {
        Err(STALE) if background() => Err("窗口处于后台"),
        other => other,
    }
}
