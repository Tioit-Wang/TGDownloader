use super::*;
use crate::diagnostics::mark;
use crate::storage::dispatch::{self, Work};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::Mutex;
use std::time::Instant;
mod checkpoint;
mod cover;
pub mod coverage;
pub mod frames;
mod pipeline;

// A cached row is a hint, never a path or a download grant.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    message_id: i32,
    media_id: String,
    size: u64,
    photo: Option<cover::Photo>,
    identity: Option<cover::Identity>,
}
fn check(peer: &str, choices: &[Choice], messages: &Value, filter: &Filter) -> Result<Vec<Value>> {
    let items = messages.as_array().ok_or("消息列表无效")?;
    choices
        .iter()
        .map(|choice| {
            let msg = items
                .iter()
                .find(|m| m["id"] == choice.message_id && m["chat"]["id"] == peer)
                .ok_or("消息已删除或不可见，请刷新")?;
            let selected = resolve_version(msg, &choice.media_id)?;
            let row = filter.select(&selected)?;
            if row["media_id"] != choice.media_id || row["size"] != choice.size {
                return Err("媒体已变更，请刷新");
            }
            Ok(row)
        })
        .collect()
}

fn open(
    app: &tauri::AppHandle,
    proxy: String,
    peer: &str,
    preferred: crate::profile::Tuning,
    check: impl Fn() -> Result<()>,
    idle: bool,
    overlapping: Option<pipeline::Verification>,
) -> Result<(Worker, PathBuf, u64, crate::profile::Tuning)> {
    group_id(peer)?;
    check()?;
    let (db, user, root) = download::context(app)?;
    super::access::guard(&db, user, peer)?;
    if db.cooling(user).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    let current = SESSION.lock().map_err(|_| "播放器不可用")?.existing(
        user as u64,
        std::path::Path::new(&root),
        &proxy,
    )?;
    mark("worker", current.is_some() as u64, 0);
    let (mut worker, path, owner, tuning) = match current {
        Some((worker, tuning)) => (worker, PathBuf::from(&root), user as u64, tuning),
        None => {
            let (worker, path, owner) = crate::workspace::connect_tuned(
                crate::workspace::data_dir(app)?,
                proxy,
                PathBuf::from(&root),
                preferred,
            )?;
            (worker, path, owner, preferred)
        }
    };
    if owner != user as u64 || path.to_str() != Some(&root) {
        return Err("账号或目录已改变");
    }
    if overlapping.as_ref().is_some_and(|v| v.joined(&worker)) {
        check()?;
        mark("cover-joined", 1, 0);
        return Ok((worker, path, owner, tuning));
    }
    let verifying = Instant::now();
    mark("groups-check", 0, 0);
    let generation = if idle {
        Some(db.tracking(user).map_err(|_| "跟踪状态不可用")?.generation)
    } else {
        None
    };
    super::access::checked_dialog(
        &mut worker,
        &db,
        user,
        peer,
        check,
        |receipt| {
            if let Some(generation) = generation
                && let Ok(mut d) = dispatch::SHARED.lock()
            {
                d.idle_metadata(user, generation, receipt, Instant::now());
            }
        },
        overlapping.is_some(),
    )?;
    if let Some(request) = overlapping {
        request.publish(&worker);
        mark("cover-verify", verifying.elapsed().as_millis() as u64, 1);
    }
    Ok((worker, path, owner, tuning))
}

pub(super) fn read(app: &tauri::AppHandle, worker: &mut Worker, request: Value) -> Result<Value> {
    let (db, user, _) = download::context(app)?;
    if db.cooling(user).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    if let Some(peer) = request["peer"].as_str().map(str::to_owned) {
        if request["method"] == "history" {
            return super::access::history(worker, &db, user, &peer, request);
        }
        super::access::guard(&db, user, &peer)?;
    }
    let result = query(worker, request);
    enforce_wait(&db, user, worker, result)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Keep the existing flat Tauri enqueue_group IPC fields"
)]
pub async fn enqueue_group(
    app: tauri::AppHandle,
    group: String,
    proxy: String,
    root: String,
    choices: Vec<Choice>,
    formats: Vec<String>,
    min_bytes: u64,
    max_bytes: u64,
    layout: String,
) -> Result<usize> {
    let filter = Filter::new(formats, min_bytes, max_bytes)?.with_layout(layout)?;
    let mut ids = HashSet::new();
    if choices.is_empty()
        || choices.len() > 1000
        || choices
            .iter()
            .any(|c| c.message_id <= 0 || !ids.insert(c.message_id))
    {
        return Err("请选择 1 至 1000 个不同的媒体");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = dispatch::direct(0, Work::Interact)?;
        with_worker(&app, proxy, &group, |worker, path, owner| {
            if path.to_str() != Some(&root) {
                return Err("目录已改变");
            }
            let mut rows = Vec::new();
            for chunk in choices.chunks(32) {
                let ids = chunk.iter().map(|c| c.message_id).collect::<Vec<_>>();
                let messages = read(
                    &app,
                    worker,
                    json!({"method":"messages","peer":group,"ids":ids}),
                )?;
                rows.extend(check(&group, chunk, &messages, &filter)?);
            }
            let (db, user, current) = download::context(&app)?;
            if user as u64 != owner || root != current {
                return Err("账号或目录已改变");
            }
            db.enqueue(user, root, rows).map_err(|_| "创建下载任务失败")
        })
    })
    .await
    .map_err(|_| "创建下载任务异常")?
    .inspect(|&added| {
        if added > 0 {
            download::automatic::wake();
        }
    })
}

#[cfg(test)]
#[test]
fn cached_selection_requires_matching_live_media() {
    let choices = [Choice {
        message_id: 7,
        media_id: "document:8".into(),
        size: 900,
        photo: None,
        identity: None,
    }];
    let mut messages = json!([{"chat":{"id":"-10","protected":false},"id":7,"protected":false,"media":{"id":"document:8","size":900,"kind":"video","mime":"video/mp4"}}]);
    let f = Filter::all();
    assert_eq!(
        check("-10", &choices, &messages, &f).unwrap()[0]["path"],
        "-10/7_document_8.mp4"
    );
    assert!(check("-11", &choices, &messages, &f).is_err());
    messages[0]["protected"] = json!(true);
    messages[0]["expiring"] = json!(false);
    assert!(check("-10", &choices, &messages, &f).is_ok());
    messages[0]["expiring"] = json!(true);
    assert!(check("-10", &choices, &messages, &f).is_err());
    messages[0]["expiring"] = json!(false);
    messages[0]["media"]["id"] = json!("document:9");
    assert!(check("-10", &choices, &messages, &f).is_err());
}

const PART: u64 = 128 * 1024;
struct StreamMeter {
    channel: tauri::ipc::Channel<[u64; 2]>,
    traffic: Option<std::sync::Arc<crate::storage::speed::Video>>,
}
struct Playing {
    source: Option<std::sync::Arc<coverage::Source>>,
    id: i64,
    worker: Option<Worker>,
    tuning: crate::profile::Tuning,
    proxy: String,
    root: PathBuf,
    owner: u64,
    row: Value,
    last: Instant,
    block: Option<(u64, Vec<u8>)>,
    meter: Option<StreamMeter>,
}
mod session;
use session::{METADATA, SESSION};
pub(crate) use session::{
    QueueLease, begin_handoff, pin_hints, register_idle, release_browse, release_hints,
    retain_browse, standalone,
};
#[test]
fn handoff_blocks_reentry_until_guard_is_dropped() {
    let tmp = tempfile::tempdir().unwrap();
    let acquire = || crate::profile::Profile::acquire(tmp.path(), std::num::NonZeroU64::MIN);
    let worker = crate::ipc::tests::with_profile(acquire().unwrap(), "flood");
    SESSION.lock().unwrap().player = Some(Playing {
        id: 1,
        worker: Some(worker),
        tuning: Default::default(),
        proxy: String::new(),
        root: tmp.path().into(),
        owner: 42,
        row: json!({}),
        last: Instant::now(),
        block: None,
        meter: None,
        source: None,
    });
    assert!(
        acquire().is_err(),
        "playback must own the real profile lock"
    );
    let lease = begin_handoff().unwrap();
    assert!(SESSION.lock().unwrap().player.is_none());
    let queue = acquire().expect("handoff must release playback before queue/login");
    assert!(acquire().is_err(), "queue must retain exclusivity");
    drop(queue);
    assert!(SESSION.lock().unwrap().allowed().is_err());
    assert!(begin_handoff().is_err());
    drop(lease);
    assert!(SESSION.lock().unwrap().allowed().is_ok());
    drop(begin_handoff().unwrap());
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Flat Tauri preview IPC with per-stream progress channel"
)]
pub async fn preview_video(
    app: tauri::AppHandle,
    proxy: String,
    peer: Option<String>,
    message: Option<i32>,
    media: Option<String>,
    close: Option<i64>,
    tuning: Option<[u32; 2]>,
    meter: tauri::ipc::Channel<[u64; 2]>,
) -> Result<i64> {
    tauri::async_runtime::spawn_blocking(move || {
        mark("preview", close.is_some() as u64, 0);
        // Serialize new metadata/stream acquisition, never delay a close behind a scan.
        let _permit = if close.is_none() {
            Some(dispatch::direct(0, Work::Interact)?)
        } else {
            None
        };
        let _meta = if close.is_none() {
            Some(METADATA.lock().map_err(|_| "媒体读取异常")?)
        } else {
            None
        };
        let mut state = SESSION.lock().map_err(|_| "播放器不可用")?;
        let slot = &mut state.player;
        if let Some(id) = close {
            if slot.as_ref().is_some_and(|p| p.id == id) {
                *slot = None;
                mark("released", 0, 0);
            }
            return Ok(0);
        }
        state.allowed()?;
        let peer = peer.ok_or("缺少视频来源")?;
        let message = message.filter(|id| *id > 0).ok_or("缺少消息编号")?;
        let preferred = tuning
            .map(|[n, bps]| crate::profile::Tuning::new(n, bps))
            .transpose()?
            .unwrap_or_default();
        state.player = None;
        state.retire_recent();
        // METADATA protects acquisition and the dialog cursor, while an
        // already running queue may finish independently during the lookup.
        drop(state);
        let (db, account, directory) = download::context(&app)?;
        let scope = db.traffic_scope(account, &directory);
        let (mut worker, root, owner, tuning) = open(
            &app,
            proxy.clone(),
            &peer,
            preferred,
            || Ok(()),
            false,
            None,
        )?;
        mark("message-check", 0, 0);
        let data = read(
            &app,
            &mut worker,
            json!({"method":"messages","peer":peer,"ids":[message]}),
        )?;
        mark("version-check", 0, 0);
        let selected = resolve_version(&data[0], media.as_deref().ok_or("缺少视频版本")?)?;
        let row = playback_media(&selected)?;
        if row["peer"] != peer
            || row["message_id"] != message
            || row["media_id"].as_str() != media.as_deref()
            || mime(&row).is_none()
        {
            return Err("视频已变更或不可用");
        }
        let id = (getrandom::u64().map_err(|_| "播放器初始化失败")? % ((1 << 52) - 1) + (1 << 52))
            as i64;
        let (_, active, current) = download::context(&app)?;
        if active != account
            || current != directory
            || active as u64 != owner
            || root.to_str() != Some(&directory)
        {
            return Err("账号或目录已改变");
        }
        let source = coverage::destination(&db, account, &directory, &row)
            .map(|path| coverage::Source::new(path, owner, &row));
        SESSION.lock().map_err(|_| "播放器不可用")?.player = Some(Playing {
            source,
            id,
            worker: Some(worker),
            tuning,
            proxy,
            root,
            owner,
            row,
            last: Instant::now(),
            block: None,
            meter: Some(StreamMeter {
                channel: meter,
                traffic: scope.map(|scope| db.speed.video(scope)),
            }),
        });
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(30));
                let Ok(mut state) = SESSION.lock() else { break };
                let slot = &mut state.player;
                let Some(p) = slot.as_ref().filter(|p| p.id == id) else {
                    break;
                };
                if p.last.elapsed() >= Duration::from_secs(120) {
                    *slot = None;
                    break;
                }
            }
        });
        mark("opened", 0, 0);
        Ok(id)
    })
    .await
    .map_err(|_| "打开视频失败")?
}
// WebView2's ISO BMFF demuxer also accepts compatible QuickTime tracks.
// Select it only for fresh video metadata, never from a filename. This is
// a playback hint, not a new accepted download format or a transcode.
fn playback_media(message: &Value) -> Result<Value> {
    let media = &message["media"];
    if media["mime"] == "video/quicktime"
        && matches!(media["kind"].as_str(), Some("video" | "document"))
    {
        let mut compatible = message.clone();
        compatible["media"]["mime"] = json!("video/mp4");
        return super::media(&compatible);
    }
    super::media(message)
}

#[test]
fn quicktime_preview_does_not_grant_download_or_skip_expiry() {
    let mut msg = json!({"chat":{"id":"-1","protected":false},"protected":false,"id":2,
        "media":{"kind":"video","mime":"video/quicktime","id":"document:3","size":500}});
    assert_eq!(mime(&playback_media(&msg).unwrap()), Some("video/mp4"));
    assert!(super::media(&msg).is_err());
    msg["expiring"] = json!(true);
    assert!(playback_media(&msg).is_err());
    msg["expiring"] = json!(false);
    msg["media"]["mime"] = json!("application/octet-stream");
    msg["media"]["name"] = json!("fake.mov");
    assert!(playback_media(&msg).is_err());
}

fn mime(row: &Value) -> Option<&'static str> {
    match row["path"].as_str()?.rsplit('.').next()? {
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mkv" => Some("video/x-matroska"),
        _ => None,
    }
}
// SESSION serializes requests for one Playing. Only the cache-miss leader
// consumes a transport receipt; every range can use the block afterwards.
pub(crate) fn video_block(
    block: &mut Option<(u64, Vec<u8>)>,
    offset: u64,
    size: u64,
    traffic: Option<&crate::storage::speed::Video>,
    fetch: impl FnOnce() -> Option<Value>,
) -> Option<Option<u64>> {
    if block.as_ref().is_some_and(|(at, _)| *at == offset) {
        return Some(None);
    }
    let data = fetch()?;
    let bytes = STANDARD.decode(data["data"].as_str()?).ok()?;
    if bytes.len() as u64 != size.checked_sub(offset)?.min(PART) {
        return None;
    }
    // Don't infer network bytes from IPC lengths, even with older engines.
    let filled = data["filled"]
        .as_u64()
        .filter(|n| *n <= (size - offset).min(4 * PART))
        .unwrap_or(bytes.len() as u64);
    let fetched = data["fetchedBytes"]
        .as_u64()
        .filter(|n| *n <= filled)
        .unwrap_or(0);
    if let Some(traffic) = traffic {
        traffic.received(fetched, Instant::now());
    }
    *block = Some((offset, bytes));
    Some(Some(fetched))
}

// WebView may repeat an abandoned Range before the original has returned.
// Join it outside both SESSION and the physical budget. No payload or access
// grant lives here: after waiting, revalidate and use the usual block cache.
fn range_gate(id: i64, offset: u64) -> Option<std::sync::Arc<Mutex<()>>> {
    use std::sync::{Arc, LazyLock, Weak};
    type Gates = std::collections::HashMap<(i64, u64), Weak<Mutex<()>>>;
    static GATES: LazyLock<Mutex<Gates>> = LazyLock::new(Default::default);
    let mut gates = GATES.lock().ok()?;
    gates.retain(|_, gate| gate.strong_count() != 0);
    let slot = gates.entry((id, offset)).or_default();
    let gate = slot.upgrade().unwrap_or_default();
    *slot = Arc::downgrade(&gate);
    Some(gate)
}

#[test]
fn range_waiters_share_only_the_same_player_and_part() {
    let gate = range_gate(42, PART).unwrap();
    let _held = gate.lock().unwrap();
    assert!(range_gate(42, PART).unwrap().try_lock().is_err());
    assert!(range_gate(43, PART).unwrap().try_lock().is_ok());
    assert!(range_gate(42, 2 * PART).unwrap().try_lock().is_ok());
}

pub(crate) fn stream(
    app: &tauri::AppHandle,
    id: i64,
    origin: &str,
    req: &tauri::http::Request<Vec<u8>>,
) -> Option<tauri::http::Response<Vec<u8>>> {
    use tauri::http::{Method, Response};
    if frames::owns(id) {
        return frames::serve(app, id, origin, req);
    }
    // A close must never wait behind a stream that is itself waiting for
    // a physical slot with SESSION held. Revalidate id after admission.
    let size = SESSION
        .lock()
        .ok()?
        .player
        .as_ref()
        .filter(|p| p.id == id)?
        .row["size"]
        .as_u64()?;
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) as u64;
    let arrival = Instant::now();
    mark("range-enter", seq, 0);
    let range = req
        .headers()
        .get("range")
        .map_or(Some("bytes=0-"), |v| v.to_str().ok())?;
    let gate = crate::media::video::segment(range, size)
        .filter(|_| req.method() != Method::HEAD)
        .and_then(|(start, _)| range_gate(id, start / PART * PART));
    let _flight = gate.as_ref().map(|g| g.lock()).transpose().ok()?;
    mark("range-join", seq, arrival.elapsed().as_millis() as u64);
    let mut permit = dispatch::direct(0, Work::Playback).ok()?;
    let mut state = SESSION.lock().ok()?;
    mark("range-admit", seq, arrival.elapsed().as_millis() as u64);
    let p = state.player.as_mut().filter(|p| p.id == id)?;
    let (db, user, root) = download::context(app).ok()?;
    if user as u64 != p.owner || p.root.to_str() != Some(&root) {
        return None;
    }
    p.last = Instant::now();
    let size = p.row["size"].as_u64()?;
    let reply = Response::builder()
        .header("Access-Control-Allow-Origin", origin)
        .header(
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges",
        )
        .header("Content-Type", mime(&p.row)?)
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    if req.method() == Method::HEAD {
        return reply.header("Content-Length", size).body(vec![]).ok();
    }
    let mut ranges = req.headers().get_all("range").iter();
    let range = ranges
        .next()
        .map_or(Some("bytes=0-"), |v| v.to_str().ok())?;
    let Some((start, end)) =
        crate::media::video::segment(range, size).filter(|_| ranges.next().is_none())
    else {
        return reply
            .status(416)
            .header("Content-Range", format!("bytes */{size}"))
            .body(vec![])
            .ok();
    };
    let offset = start / PART * PART;
    mark("range-position", seq, start.saturating_mul(10000) / size);
    // A first read or discontinuity is latency sensitive. Only expand when
    // the browser asks for the next block and its Range covers the window.
    let sequential = p.block.as_ref().is_some_and(|(at, _)| *at + PART == offset)
        && end + 1 >= size.min(offset + 4 * PART);
    let end = end.min(offset + PART - 1);
    if !p.block.as_ref().is_some_and(|(at, _)| *at == offset) {
        let traffic = p.meter.as_ref().and_then(|m| m.traffic.clone());
        let started = Instant::now();
        let source = p.source.clone();
        // An engine prefetch must not jump over a hole into a resumed block.
        let sequential = sequential && source.is_none();
        let request = json!({"method":"video_part","peer":p.row["peer"],"message_id":p.row["message_id"],"media_id":p.row["media_id"],"size":size,"offset":offset,"sequential":sequential});
        if p.worker.is_none() {
            if db.cooling(user).ok()? {
                return None;
            }
            let (worker, path, owner) = crate::workspace::connect_tuned(
                crate::workspace::data_dir(app).ok()?,
                p.proxy.clone(),
                p.root.clone(),
                p.tuning,
            )
            .ok()?;
            if path != p.root || owner != p.owner {
                return None;
            }
            p.worker = Some(worker);
        }
        let (pin, mut worker) = session::ReadGuard::playback(&SESSION, &mut state, id).ok()?;
        drop(state);
        mark("part-start", seq, offset / PART);
        let mut block = None;
        let local = source.as_ref().and_then(|s| s.reader()?.read(offset));
        let hit = local.is_some();
        mark(
            if hit {
                "checkpoint-hit"
            } else {
                "checkpoint-miss"
            },
            seq,
            offset,
        );
        let result = if local.is_some() {
            Some(Some(0))
        } else {
            video_block(&mut block, offset, size, traffic.as_deref(), || {
                read(app, &mut worker, request)
                    .inspect(|data| crate::diagnostics::part_timing(seq, &data["timing"]))
                    .inspect_err(|_| mark("part-failed", seq, started.elapsed().as_millis() as u64))
                    .ok()
            })
        };
        drop(worker);
        drop(pin);
        mark("part-elapsed", seq, started.elapsed().as_millis() as u64);
        let fetched = result??;
        let ms = started.elapsed().as_millis() as u64;
        mark("part", fetched, ms);
        permit.success(fetched);
        let (_, active, current) = download::context(app).ok()?;
        if active != user || current != root {
            return None;
        }
        state = SESSION.lock().ok()?;
        let Some(p) = state
            .player
            .as_mut()
            .filter(|p| p.id == id && p.worker.as_ref().is_some_and(Worker::connected))
        else {
            mark("range-retired", seq, ms);
            return None;
        };
        p.block = block;
        if let Some(meter) = &p.meter {
            let _ = meter.channel.send([fetched, ms]);
        }
        mark("range-fetched", seq, fetched);
        if !hit {
            for i in 0..fetched.div_ceil(PART).max(1) {
                crate::storage::preview_cache::observe_playback(
                    &db,
                    user,
                    &p.row,
                    offset + i * PART,
                );
            }
        }
    } else {
        mark("range-local", seq, 0);
    }
    let body = state
        .player
        .as_ref()
        .filter(|p| p.id == id)?
        .block
        .as_ref()?
        .1
        .get((start - offset) as usize..=(end - offset) as usize)?
        .to_vec();
    mark("range-reply", seq, arrival.elapsed().as_millis() as u64);
    reply
        .status(206)
        .header("Content-Length", body.len())
        .header("Content-Range", format!("bytes {start}-{end}/{size}"))
        .body(body)
        .ok()
}

pub(super) fn with_worker<T>(
    app: &tauri::AppHandle,
    proxy: String,
    peer: &str,
    action: impl FnOnce(&mut Worker, &std::path::Path, u64) -> Result<T>,
) -> Result<T> {
    with_guarded_worker(app, proxy, peer, || Ok(()), false, action)
}

pub(super) fn with_guarded_worker<T>(
    app: &tauri::AppHandle,
    proxy: String,
    peer: &str,
    check: impl Fn() -> Result<()>,
    idle: bool,
    action: impl FnOnce(&mut Worker, &std::path::Path, u64) -> Result<T>,
) -> Result<T> {
    group_id(peer)?;
    let _pin;
    let meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
    let (mut worker, path, owner, _) = open(
        app,
        proxy.clone(),
        peer,
        Default::default(),
        check,
        idle,
        None,
    )?;
    _pin = session::ReadGuard::register(&SESSION, &worker, owner, &path, &proxy)?;
    // Dialog cursors are serialized, independent message reads are not.
    drop(meta);
    action(&mut worker, &path, owner)
}

pub(crate) fn with_desktop_worker<T>(
    app: &tauri::AppHandle,
    proxy: String,
    action: impl FnOnce(&mut Worker, u64) -> Result<T>,
) -> Result<T> {
    with_checked_desktop_worker(app, proxy, || Ok(()), action)
}

pub(crate) fn with_checked_desktop_worker<T>(
    app: &tauri::AppHandle,
    proxy: String,
    check: impl Fn() -> Result<()>,
    action: impl FnOnce(&mut Worker, u64) -> Result<T>,
) -> Result<T> {
    let _meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
    check()?;
    let (_, user, root) = download::context(app)?;
    let current = SESSION.lock().map_err(|_| "播放器不可用")?.existing(
        user as u64,
        std::path::Path::new(&root),
        &proxy,
    )?;
    let mut worker = if let Some((client, _)) = current {
        client
    } else {
        check()?;
        let (client, path, owner) = crate::workspace::connect(app.clone(), proxy)?;
        if owner != user as u64 || path.to_str() != Some(&root) {
            return Err("账号或目录已改变");
        }
        client
    };
    action(&mut worker, user as u64)
}

#[tauri::command]
pub async fn comparison_wait(app: tauri::AppHandle, account: String, root: String) -> Result<i64> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, owner, selected) = download::context(&app)?;
        if owner.to_string() != account || selected != root {
            return Err("账号或目录已改变");
        }
        db.remaining_wait(owner).map_err(|_| "读取冷却状态失败")
    })
    .await
    .map_err(|_| "读取冷却状态失败")?
}

#[tauri::command]
pub fn cancel_covers(token: String) -> Result<()> {
    pipeline::cancel(&token)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Preserve the original flat media_covers IPC"
)]
pub async fn media_covers(
    app: tauri::AppHandle,
    proxy: String,
    peer: String,
    choices: Vec<Choice>,
    idle: Option<bool>,
    visit: Option<String>,
    comparison: Option<bool>,
    webview: tauri::Webview,
    stream: Option<tauri::ipc::JavaScriptChannelId>,
    token: Option<String>,
    small: Option<bool>,
) -> Result<Value> {
    let stream = stream.map(|id| id.channel_on(webview));
    let background = idle == Some(true);
    if choices.is_empty() || choices.len() > if background { 6 } else { 32 } {
        return Err("预览图批次无效");
    }
    let task = pipeline::Task::register(token)?;
    tauri::async_runtime::spawn_blocking(move || {
        task.check()?;
        group_id(&peer)?;
        let requests = choices
            .iter()
            .map(|c| c.cover_request(&peer))
            .collect::<Result<Vec<_>>>()?;
        let id = peer.parse::<i64>().map_err(|_| "群组编号无效")?;
        let (db, account, root) = download::context(&app)?;
        let explain = |error| {
            if !background {
                db.cover_failure(account, id, error)
            } else {
                error
            }
        };
        let scope = db
            .browse_scope(account, id, visit.as_deref(), background)
            .map_err(explain)?;
        let ctx = cover::Context {
            db: &db,
            base: crate::workspace::data_dir(&app)?,
            account,
            root: &root,
            peer: &peer,
            visit: visit.as_deref(),
        };
        let check = || {
            if background
                && (!super::cadence::cover_allowed()
                    || db.sync_paused(account, id).map_err(|_| "同步状态不可用")?)
            {
                return Err("后台封面已暂停");
            }
            let (_, owner, selected) = download::context(&app)?;
            if owner != account
                || root != selected
                || db.browse_scope(account, id, visit.as_deref(), background)? != scope
            {
                return Err("跟踪状态已变更");
            }
            Ok(())
        };
        let options = pipeline::Options {
            id,
            background,
            comparison: comparison == Some(true),
            small: small == Some(true) && comparison != Some(true),
        };
        let mut delivered = 0;
        let run = pipeline::run(
            &app,
            &ctx,
            options,
            proxy,
            scope,
            requests,
            &task,
            check,
            stream.as_ref(),
            &mut delivered,
        );
        let result = run.map_err(explain);
        if let Err("平台等待尚未结束" | "平台等待，请稍后继续") = result
            && let Ok(mut d) = dispatch::SHARED.lock()
        {
            d.cover_cooldown();
        }
        // IPC callbacks may finish after the invoke promise. Return the exact
        // count even on a late failure so the receiver can drain successful slots.
        match result {
            Ok(_) if stream.is_some() => Ok(json!({"streamed":delivered})),
            Err(error) if delivered > 0 => Ok(json!({"streamed":delivered,"error":error})),
            other => other,
        }
    })
    .await
    .map_err(|_| "预览图读取失败")?
}
