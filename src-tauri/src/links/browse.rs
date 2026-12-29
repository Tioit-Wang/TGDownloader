use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::Mutex;
use std::time::Instant;

// A cached row is a hint, never a path or a download grant.
#[derive(serde::Deserialize)]
pub struct Choice {
    message_id: i32,
    media_id: String,
    size: u64,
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
) -> Result<(Worker, PathBuf, u64, crate::profile::Tuning)> {
    group_id(peer)?;
    let (db, user, root) = download::context(app)?;
    if db.cooling(user).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    let current = SESSION.lock().map_err(|_| "播放器不可用")?.existing(
        user as u64,
        std::path::Path::new(&root),
        &proxy,
    )?;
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
    let groups = crate::workspace::checked_groups(&mut worker, &db, user)?;
    let chat = groups
        .iter()
        .find(|g| g["id"] == peer)
        .ok_or("无权限或会话不可访问")?;
    if chat["protected"] != false {
        return Err("会话禁止保存");
    }
    Ok((worker, path, owner, tuning))
}

pub(super) fn read(app: &tauri::AppHandle, worker: &mut Worker, request: Value) -> Result<Value> {
    let (db, user, _) = download::context(app)?;
    if db.cooling(user).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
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
            db.enqueue(user, root, rows).map_err(|_| "入队失败")
        })
    })
    .await
    .map_err(|_| "入队线程异常")?
}

#[cfg(test)]
#[test]
fn cached_selection_requires_matching_live_media() {
    let choices = [Choice {
        message_id: 7,
        media_id: "document:8".into(),
        size: 900,
    }];
    let mut messages = json!([{"chat":{"id":"-10","protected":false},"id":7,"protected":false,"media":{"id":"document:8","size":900,"kind":"video","mime":"video/mp4"}}]);
    let f = Filter::all();
    assert_eq!(
        check("-10", &choices, &messages, &f).unwrap()[0]["path"],
        "-10/7_document_8.mp4"
    );
    assert!(check("-11", &choices, &messages, &f).is_err());
    messages[0]["protected"] = json!(true);
    assert!(check("-10", &choices, &messages, &f).is_err());
    messages[0]["protected"] = json!(false);
    messages[0]["media"]["id"] = json!("document:9");
    assert!(check("-10", &choices, &messages, &f).is_err());
}

const PART: u64 = 128 * 1024;
struct Playing {
    id: i64,
    worker: Option<Worker>,
    tuning: crate::profile::Tuning,
    proxy: String,
    root: PathBuf,
    owner: u64,
    row: Value,
    last: Instant,
    block: Option<(u64, Vec<u8>)>,
}
mod session;
use session::{METADATA, SESSION};
pub(crate) use session::{QueueLease, begin_handoff};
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
pub async fn preview_video(
    app: tauri::AppHandle,
    proxy: String,
    peer: Option<String>,
    message: Option<i32>,
    media: Option<String>,
    close: Option<i64>,
    tuning: Option<[u32; 2]>,
) -> Result<i64> {
    tauri::async_runtime::spawn_blocking(move || {
        // Serialize new metadata/stream acquisition, never delay a close behind a scan.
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
        // METADATA protects acquisition and the dialog cursor, while an
        // already running queue may finish independently during the lookup.
        drop(state);
        let (mut worker, root, owner, tuning) = open(&app, proxy.clone(), &peer, preferred)?;
        let data = read(
            &app,
            &mut worker,
            json!({"method":"messages","peer":peer,"ids":[message]}),
        )?;
        let selected = resolve_version(&data[0], media.as_deref().ok_or("缺少视频版本")?)?;
        let row = super::media(&selected)?;
        if row["peer"] != peer
            || row["message_id"] != message
            || row["media_id"].as_str() != media.as_deref()
            || mime(&row).is_none()
        {
            return Err("视频已变更或不可用");
        }
        let id = (getrandom::u64().map_err(|_| "播放器初始化失败")? % ((1 << 52) - 1) + (1 << 52))
            as i64;
        let (_, active, directory) = download::context(&app)?;
        if active as u64 != owner || root.to_str() != Some(&directory) {
            return Err("账号或目录已改变");
        }
        SESSION.lock().map_err(|_| "播放器不可用")?.player = Some(Playing {
            id,
            worker: Some(worker),
            tuning,
            proxy,
            root,
            owner,
            row,
            last: Instant::now(),
            block: None,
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
        Ok(id)
    })
    .await
    .map_err(|_| "打开视频失败")?
}
fn mime(row: &Value) -> Option<&'static str> {
    match row["path"].as_str()?.rsplit('.').next()? {
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mkv" => Some("video/x-matroska"),
        _ => None,
    }
}
pub(crate) fn stream(
    app: &tauri::AppHandle,
    id: i64,
    origin: &str,
    req: &tauri::http::Request<Vec<u8>>,
) -> Option<tauri::http::Response<Vec<u8>>> {
    use tauri::http::{Method, Response};
    let mut state = SESSION.lock().ok()?;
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
    let end = end.min(offset + PART - 1);
    if p.block.as_ref().is_none_or(|(at, _)| *at != offset) {
        let request = json!({"method":"video_part","peer":p.row["peer"],"message_id":p.row["message_id"],"media_id":p.row["media_id"],"size":size,"offset":offset});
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
        let data = read(app, p.worker.as_mut()?, request).ok()?;
        let bytes = STANDARD.decode(data["data"].as_str()?).ok()?;
        if bytes.len() as u64 != (size - offset).min(PART) {
            return None;
        }
        p.block = Some((offset, bytes));
    }
    let body = p
        .block
        .as_ref()?
        .1
        .get((start - offset) as usize..=(end - offset) as usize)?
        .to_vec();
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
    group_id(peer)?;
    let _meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
    let (mut worker, path, owner, _) = open(app, proxy, peer, Default::default())?;
    action(&mut worker, &path, owner)
}

pub(crate) fn with_desktop_worker<T>(
    app: &tauri::AppHandle,
    proxy: String,
    action: impl FnOnce(&mut Worker, u64) -> Result<T>,
) -> Result<T> {
    let _meta = METADATA.lock().map_err(|_| "媒体读取异常")?;
    let (_, user, root) = download::context(app)?;
    let current = SESSION.lock().map_err(|_| "播放器不可用")?.existing(
        user as u64,
        std::path::Path::new(&root),
        &proxy,
    )?;
    let mut worker = if let Some((client, _)) = current {
        client
    } else {
        let (client, path, owner) = crate::workspace::connect(app.clone(), proxy)?;
        if owner != user as u64 || path.to_str() != Some(&root) {
            return Err("账号或目录已改变");
        }
        client
    };
    action(&mut worker, user as u64)
}

#[tauri::command]
pub async fn media_covers(
    app: tauri::AppHandle,
    proxy: String,
    peer: String,
    choices: Vec<Choice>,
) -> Result<Vec<Option<String>>> {
    if choices.is_empty() || choices.len() > 6 {
        return Err("预览图批次无效");
    }
    tauri::async_runtime::spawn_blocking(move||with_worker(&app,proxy,&peer,|worker,_,_|{
        choices.iter().map(|c|{
            let request=json!({"method":"media_cover","peer":peer,"message_id":c.message_id,"media_id":c.media_id,"size":c.size});
            match read(&app,worker,request){
                Ok(v)=>Ok(v["data"].as_str().filter(|s|s.len()<=983040&&s.starts_with("/9j/")).map(str::to_owned)),
                Err("读取失败，请稍后重试")=>Ok(None),
                Err(e)=>Err(e),
            }
        }).collect()
    })).await.map_err(|_|"预览图读取失败")?
}
