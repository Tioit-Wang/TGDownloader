//! A batch is a short-lived set of *message resolutions*. Each image gets a
//! separate engine frame, dispatch permit and delivery; never wait for a wave.
use super::*;
use std::collections::HashMap;
use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};

const CANCELLED: &str = "封面请求已取消";
const INVALID: &str = "预览图批次无效";
const FAILED: &str = "预览读取异常";
static TASKS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);

pub(super) struct Task {
    key: Option<String>,
    stopped: Arc<AtomicBool>,
}
impl Task {
    pub(super) fn register(key: Option<String>) -> Result<Self> {
        let stopped = Arc::new(AtomicBool::new(false));
        if let Some(key) = &key {
            if !(1..=64).contains(&key.len())
                || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(INVALID);
            }
            let mut tasks = TASKS.lock().map_err(|_| FAILED)?;
            if tasks.len() >= 32 || tasks.contains_key(key) {
                return Err(INVALID);
            }
            tasks.insert(key.clone(), stopped.clone());
        }
        Ok(Self { key, stopped })
    }
    pub(super) fn check(&self) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            Err(CANCELLED)
        } else {
            Ok(())
        }
    }
}
impl Drop for Task {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            TASKS.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
        }
    }
}
pub(super) fn cancel(token: &str) -> Result<()> {
    if let Some(flag) = TASKS.lock().map_err(|_| FAILED)?.get(token) {
        flag.store(true, Ordering::Release);
    }
    Ok(())
}

// Only concurrent callers already waiting on METADATA may share a check.
// There is no time-based permission cache, nor any pin on a signed-out worker.
#[derive(PartialEq)]
struct Key {
    account: i64,
    peer: i64,
    scope: (i64, i64, i64),
    visit: Option<String>,
}
pub(super) struct Verification {
    started: Instant,
    key: Key,
}
struct Verified {
    at: Instant,
    key: Key,
    epoch: String,
}
static LAST: Mutex<Option<Verified>> = Mutex::new(None);
impl Verification {
    fn matches(&self, previous: &Verified, worker: &Worker) -> bool {
        self.started <= previous.at
            && previous.key == self.key
            && previous.epoch == worker.transport_epoch()
    }
    pub(super) fn joined(&self, worker: &Worker) -> bool {
        LAST.lock().is_ok_and(|mut last| {
            if last.as_ref().is_some_and(|v| self.matches(v, worker)) {
                return true;
            }
            // A failed refresh must not leave previous evidence available.
            *last = None;
            false
        })
    }
    pub(super) fn publish(self, worker: &Worker) {
        if let Ok(mut last) = LAST.lock() {
            *last = Some(Verified {
                at: Instant::now(),
                key: self.key,
                epoch: worker.transport_epoch().to_owned(),
            });
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Options {
    pub id: i64,
    pub background: bool,
    pub comparison: bool,
    pub small: bool,
}

fn prepare(
    peer: &str,
    requests: &mut [Value],
    small: bool,
    fetch: impl FnOnce(Value) -> Result<Value>,
) -> Result<()> {
    if !(1..=32).contains(&requests.len()) {
        return Err(INVALID);
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for req in requests.iter() {
        if req["peer"] != peer {
            return Err(INVALID);
        }
        let id = req["message_id"]
            .as_i64()
            .filter(|n| (1..=i32::MAX as i64).contains(n))
            .ok_or(INVALID)?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    let now = Instant::now();
    let receipt = fetch(json!({"method":"cover_batch","peer":peer,"ids":ids}))?;
    let batch = receipt["batch"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or(INVALID)?;
    if receipt["count"].as_u64() != Some(ids.len() as u64) {
        return Err(INVALID);
    }
    mark(
        "cover-prepare",
        ids.len() as u64,
        now.elapsed().as_millis() as u64,
    );
    if let Some(attempts) = receipt["rpc_meter_v1"]["attempts"].as_u64() {
        mark(
            "cover-rpc",
            attempts,
            receipt["rpc_meter_v1"]["replies"]
                .as_u64()
                .unwrap_or_default(),
        );
    }
    for req in requests {
        req["batch"] = batch.into();
        if small
            && req["media_id"]
                .as_str()
                .is_some_and(|m| m.starts_with("document:"))
        {
            req["small"] = true.into();
        }
    }
    Ok(())
}

fn image_slot(c: &Value, options: Options, image: Result<Value>) -> Result<Value> {
    match image {
        Err(NO_COVER)
            if !options.background
                && c["media_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("document:")) =>
        {
            Ok(json!({"frame":true}))
        }
        Err(reason @ (NO_COVER | NETWORK | "读取失败，请稍后重试" | "预览数据无效")) => {
            if options.comparison {
                Ok(json!({"failure":reason}))
            } else {
                Ok(Value::Null)
            }
        }
        other => other,
    }
}

// Assign the next item *after* taking a lane, so a delayed permit cannot
// strand the visible first item behind prefetch. Workers only hold one permit.
fn drain(
    len: usize,
    lanes: usize,
    task: &Task,
    job: impl Fn(&AtomicUsize, &AtomicBool) -> Result<Option<(usize, Value)>> + Sync,
    mut send: impl FnMut(usize, Value) -> Result<()>,
) -> Result<()> {
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    std::thread::scope(|s| {
        let (tx, rx) = mpsc::sync_channel(lanes);
        for _ in 0..lanes.min(len) {
            let (tx, job, next, failed) = (tx.clone(), &job, &next, &failed);
            s.spawn(move || {
                while next.load(Ordering::Acquire) < len
                    && !failed.load(Ordering::Acquire)
                    && task.check().is_ok()
                {
                    let value = match job(next, failed) {
                        Ok(Some(pair)) => Ok(pair),
                        Ok(None) => break,
                        Err(error) => {
                            failed.store(true, Ordering::Release);
                            Err(error)
                        }
                    };
                    if tx.send(value).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let mut count = 0;
        for reply in rx {
            task.check()?;
            let (index, value) = reply?;
            if let Err(error) = send(index, value) {
                failed.store(true, Ordering::Release);
                return Err(error);
            }
            count += 1;
        }
        task.check()?;
        if count == len { Ok(()) } else { Err(FAILED) }
    })
}

fn metrics(worker: &mut Worker) {
    if std::env::var_os("TGD_MEDIA_TRACE").as_deref() != Some(std::ffi::OsStr::new("1")) {
        return;
    }
    // Engine counters are cumulative within a transport. Status is local only.
    if let Ok(status) = query(worker, json!({"method":"status"})) {
        let number = |key: &str| status[key].as_u64().unwrap_or_default();
        mark("cover-waits", number("flood_waits"), number("wait_ms"));
        mark("cover-remaining", number("cooldown_ms"), 0);
        mark("cover-cap", number("cover_cap"), number("cover_peak_dc"));
        mark(
            "cover-queued",
            number("cover_queued"),
            number("cover_queue_ms"),
        );
        mark(
            "cover-config",
            number("cover_config_ms"),
            number("disconnects"),
        );
        mark(
            "cover-connect",
            number("first_connect_ms"),
            number("first_bind_ms"),
        );
        mark(
            "cover-transfer",
            number("first_request_ms"),
            number("first_file_ms"),
        );
        mark(
            "cover-retries",
            number("socket_reconnects"),
            number("part_retries"),
        );
    }
}

// Re-resolve only the expired slots, once. Neither an ordinary failure nor
// a permission/cooldown error may trigger another control request here.
fn retry_expired(
    requests: &[Value],
    task: &Task,
    mut round: impl FnMut(&[usize], bool, &mut dyn FnMut(usize, Value) -> Result<()>) -> Result<()>,
    mut publish: impl FnMut(usize, Value) -> Result<()>,
) -> Result<()> {
    let all: Vec<_> = (0..requests.len()).collect();
    let mut expired = Vec::new();
    round(&all, false, &mut |index, value| {
        if value["failure"] == "封面引用已过期" {
            expired.push(index);
            Ok(())
        } else {
            publish(index, value)
        }
    })?;
    if !expired.is_empty() {
        task.check()?;
        mark("cover-renew", expired.len() as u64, 0);
        round(&expired, true, &mut publish)?;
    }
    Ok(())
}

// Scroll cancellation retires the work, not a healthy file transport. The
// next batch still gets a fresh permission check; no canceled slots are sent.
fn reusable(result: &Result<()>, scope_valid: bool) -> bool {
    scope_valid && matches!(result, Ok(()) | Err(CANCELLED))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run(
    app: &tauri::AppHandle,
    ctx: &cover::Context<'_>,
    options: Options,
    proxy: String,
    scope: (i64, i64, i64),
    mut requests: Vec<Value>,
    task: &Task,
    check: impl Fn() -> Result<()> + Sync,
    stream: Option<&tauri::ipc::Channel<Value>>,
    delivered: &mut usize,
) -> Result<Value> {
    let started = Instant::now();
    let Options {
        id,
        background,
        small,
        ..
    } = options;
    let warm = || dispatch::warm(ctx.db, ctx.account, id, Work::IdleCover(0));
    let verification = (!background).then(|| Verification {
        started,
        key: Key {
            account: ctx.account,
            peer: id,
            scope,
            visit: ctx.visit.map(str::to_owned),
        },
    });
    let first = if background {
        warm()?
    } else {
        dispatch::direct(id, Work::Cover(0))?
    };
    let cancel = first.cancellation();
    let guard = || {
        if cancel.load(Ordering::Acquire) {
            return Err("预热请求已失效");
        }
        check()
    };
    let metadata = METADATA.lock().map_err(|_| FAILED)?;
    task.check()?;
    let (mut worker, path, owner, _) = open(
        app,
        proxy.clone(),
        ctx.peer,
        Default::default(),
        guard,
        background,
        verification,
    )?;
    if owner != ctx.account as u64 || path.to_str() != Some(ctx.root) {
        return Err("账号或目录已改变");
    }
    let _pin = session::ReadGuard::register(&SESSION, &worker, owner, &path, &proxy)?;
    mark(
        "cover-session",
        started.elapsed().as_millis() as u64,
        requests.len() as u64,
    );
    drop(metadata);
    task.check()?;
    let first = if background {
        Some(first)
    } else {
        first.before_send(&check)?;
        prepare(ctx.peer, &mut requests, small, |req| {
            read(app, &mut worker, req)
        })?;
        drop(first);
        None
    };
    let initial = Mutex::new(first);
    let mut out = vec![Value::Null; requests.len()];
    let transport = Mutex::new(worker);
    // The opt-in desktop benchmark can only reduce the worker count. All
    // normal dispatch, playback, account and per-DC limits still apply.
    let mut lanes = if background { 1 } else { 8 };
    if cfg!(debug_assertions)
        && !background
        && std::env::var_os("TGD_COVER_BENCH").as_deref() == Some(std::ffi::OsStr::new("1"))
    {
        if let Some(n) = task
            .key
            .as_deref()
            .and_then(|s| s.strip_prefix("bench-"))
            .and_then(|s| s.split_once('-'))
            .and_then(|(n, _)| n.parse::<usize>().ok())
        {
            lanes = n.clamp(1, lanes);
        }
    }
    let result = retry_expired(
        &requests,
        task,
        |indices, retry, emit| {
            let mut selected: Vec<_> = indices.iter().map(|&i| requests[i].clone()).collect();
            if retry {
                let permit = dispatch::direct(id, Work::Cover(0))?;
                task.check()?;
                permit.before_send(&check)?;
                let mut client = transport.lock().map_err(|_| FAILED)?.fork();
                prepare(ctx.peer, &mut selected, small, |req| {
                    read(app, &mut client, req)
                })?;
            }
            drain(
                selected.len(),
                lanes,
                task,
                |next, failed| {
                    let mut permit = if background {
                        match initial.lock().map_err(|_| FAILED)?.take() {
                            Some(slot) => slot,
                            None => warm()?,
                        }
                    } else {
                        dispatch::direct(id, Work::PreparedCover)?
                    };
                    let i = next.fetch_add(1, Ordering::AcqRel);
                    let Some(c) = selected.get(i) else {
                        return Ok(None);
                    };
                    let cancelled = permit.cancellation();
                    let live = || {
                        task.check().is_ok()
                            && !failed.load(Ordering::Acquire)
                            && !cancelled.load(Ordering::Acquire)
                            && (!background || super::super::cadence::cover_allowed())
                    };
                    if !live() {
                        return Ok(None);
                    }
                    let mut client = transport.lock().map_err(|_| FAILED)?.fork();
                    let mut measured = None;
                    let image = ctx.render(
                        c.clone(),
                        live,
                        |req| {
                            permit.before_send(&check)?;
                            if !live() {
                                return Err(CANCELLED);
                            }
                            permit.begin_transfer();
                            let at = Instant::now();
                            let reply = read(app, &mut client, req);
                            permit.end_transfer();
                            mark(
                                "cover-file",
                                at.elapsed().as_millis() as u64,
                                u64::from(reply.is_ok()),
                            );
                            reply
                        },
                        |bytes| measured = Some(bytes),
                    );
                    if let Some(bytes) = measured {
                        permit.success(bytes);
                    } else if matches!(image, Err(NETWORK | "读取失败，请稍后重试")) {
                        permit.failed();
                    }
                    task.check()?;
                    permit.current(&check)?;
                    let slot = match image {
                        Err("封面引用已过期") if !background && !retry => {
                            json!({"failure":"封面引用已过期"})
                        }
                        Err("封面引用已过期") => {
                            image_slot(c, options, Err("读取失败，请稍后重试"))?
                        }
                        other => image_slot(c, options, other)?,
                    };
                    Ok(Some((indices[i], slot)))
                },
                emit,
            )
        },
        |index, value| {
            check()?;
            if let Some(channel) = stream {
                channel
                    .send(json!({"index":index,"value":value}))
                    .map_err(|_| FAILED)?;
                *delivered += 1;
                if *delivered == 1 {
                    mark(
                        "cover-first",
                        started.elapsed().as_millis() as u64,
                        requests.len() as u64,
                    );
                }
            } else {
                out[index] = value;
            }
            Ok(())
        },
    );
    if !background {
        let mut worker = transport.into_inner().map_err(|_| FAILED)?;
        metrics(&mut worker);
        if reusable(&result, check().is_ok()) {
            retain_browse(&worker, owner, &path, &proxy);
        }
    }
    mark(
        "cover-finish",
        started.elapsed().as_millis() as u64,
        *delivered as u64,
    );
    result?;
    check()?;
    Ok(Value::Array(out))
}

#[cfg(test)]
mod tests;
