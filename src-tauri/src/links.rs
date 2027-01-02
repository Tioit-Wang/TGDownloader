pub mod access;
pub mod browse;
pub mod cadence;
pub mod discovery;
pub mod download;
pub mod history;
pub mod idle;
pub(crate) mod intake;
pub mod nearby;
pub(crate) mod remote;
pub mod sync_all;
#[derive(Default)]
pub struct Plans(std::sync::Mutex<Option<download::Plan>>);
use crate::ipc::{Kind, Worker};
use serde_json::{Value, json};
use std::{collections::HashSet, path::PathBuf, time::Duration};

type Result<T> = std::result::Result<T, &'static str>;
// Internal signal shared across the legacy Result boundary. Never branch on UI wording.
pub(crate) const PLATFORM_WAIT: &str = "flood_wait";

pub(crate) const NO_COVER: &str = "no_usable_cover";
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RequestFailure {
    PlatformWait,
    Access,
    Expired,
    Transient,
    Album,
    Other,
    NoCover,
}
impl RequestFailure {
    pub(crate) fn from_wire(code: &str) -> Self {
        match code {
            PLATFORM_WAIT | "transport_flood" => Self::PlatformWait,
            "channel_private" | "peer_not_resolved" | "chat_admin_required" => Self::Access,
            "no_album" => Self::Album,
            "no_cover" | "cover_too_large" => Self::NoCover,
            c if crate::workspace::expired(c) => Self::Expired,
            c if transient(c) => Self::Transient,
            _ => Self::Other,
        }
    }
    fn signal(self) -> &'static str {
        match self {
            Self::PlatformWait => PLATFORM_WAIT,
            Self::Access => "无权限或会话不可访问",
            Self::Expired => crate::workspace::EXPIRED,
            Self::Transient => NETWORK,
            Self::Album => "相册已变更",
            Self::NoCover => NO_COVER,
            Self::Other => "读取失败，请稍后重试",
        }
    }
}

// Translate a protocol wait into a display message only after committing the deadline.
pub(crate) fn enforce_wait<T>(
    db: &crate::storage::Store,
    user: i64,
    worker: &mut Worker,
    result: Result<T>,
) -> Result<T> {
    match result {
        Err(PLATFORM_WAIT) => {
            db.scan_wait(user, download::wait_seconds(worker))
                .map_err(|_| "保存冷却失败")?;
            Err("平台等待，请稍后继续")
        }
        other => other,
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Link {
    peer: String,
    id: i32,
    single: bool,
}
fn positive(s: &str) -> Option<i32> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok().filter(|v| *v > 0)
}
fn parse(line: &str) -> Option<Link> {
    let line = line.trim();
    let path = line
        .strip_prefix("https://t.me/")
        .or_else(|| line.strip_prefix("t.me/"))?;
    // Telegram may copy an album member with ?single. Imported links always expand the album.
    let path = match path.split_once('?') {
        None => path,
        Some((p, "single")) => p,
        _ => return None,
    };
    let parts: Vec<_> = path.trim_end_matches('/').split('/').collect();
    let (peer, rest) = match parts.as_slice() {
        ["c", raw, rest @ ..] if raw.bytes().all(|b| b.is_ascii_digit()) => {
            let channel = raw
                .parse::<i64>()
                .ok()
                .filter(|v| (1..1_000_000_000_000).contains(v))?;
            ((-1_000_000_000_000i64 - channel).to_string(), rest)
        }
        [name, rest @ ..]
            if (1..=32).contains(&name.len())
                && name.as_bytes()[0].is_ascii_alphabetic()
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') =>
        {
            let name = name.to_ascii_lowercase();
            if matches!(
                name.as_str(),
                "c" | "s"
                    | "joinchat"
                    | "share"
                    | "addstickers"
                    | "proxy"
                    | "socks"
                    | "login"
                    | "iv"
                    | "boost"
            ) {
                return None;
            }
            (format!("@{name}"), rest)
        }
        _ => return None,
    };
    let id = match rest {
        [id] => positive(id)?,
        [topic, id] => {
            positive(topic)?;
            positive(id)?
        }
        _ => return None,
    };
    Some(Link {
        peer,
        id,
        single: false,
    })
}
pub(crate) fn query(w: &mut Worker, req: Value) -> Result<Value> {
    let id = w.send(req, Duration::from_secs(40)).map_err(ipc_failure)?;
    let event = w.receive().map_err(ipc_failure)?;
    if event.id != id {
        return Err("响应不匹配");
    }
    if event.kind != Kind::Result {
        let code = event.data.as_str().unwrap_or_default();
        let failure = RequestFailure::from_wire(code);
        crate::diagnostics::mark(
            "engine-failure",
            failure as u64,
            match code {
                "invalid_media" => 1,
                "invalid_offset" => 2,
                "invalid_size" => 3,
                "size_mismatch" => 4,
                "media_changed" => 5,
                "content_protected" => 6,
                "invalid_request" => 7,
                "wrong_peer" => 8,
                "cover_batch_expired" => 9,
                _ => 0,
            },
        );
        if code == "cover_batch_expired" {
            return Err("封面引用已过期");
        }
        return Err(failure.signal());
    }
    Ok(event.data)
}
fn resolve(w: &mut Worker, link: &Link) -> Result<Vec<Value>> {
    let chat = query(w, json!({"method":"resolve_chat","peer":link.peer}))?;
    if !chat["protected"].is_boolean() {
        return Err("会话信息不完整");
    }
    let peer = chat["id"].as_str().ok_or("会话无效")?;
    let data = query(w, json!({"method":"messages","peer":peer,"ids":[link.id]}))?;
    let msg = &data[0];
    if msg.is_null() {
        return Err("消息已删除或不可见");
    }
    if msg["id"] != link.id || msg["chat"]["id"] != peer {
        return Err("消息来源不匹配");
    }
    check_message(msg)?;
    if !link.single && msg["group_id"].is_string() {
        let album = query(
            w,
            json!({"method":"album","peer":peer,"message_id":link.id}),
        )?;
        let rows = album.as_array().ok_or("相册读取失败")?;
        if !rows.iter().any(|m| m["id"] == link.id)
            || rows
                .iter()
                .any(|m| m["group_id"] != msg["group_id"] || m["chat"]["id"] != peer)
        {
            return Err("相册已变更");
        }
        return Ok(rows.clone());
    }
    Ok(vec![msg.clone()])
}
mod versions;
use versions::resolve_version;
fn media(m: &Value) -> Result<Value> {
    parse_media(m, false)
}
const EXPIRY_UNKNOWN: &str = "请更新引擎以核验消息有效期";
// Forwarding restrictions are independent of read access and message expiry.
pub(crate) fn check_message(m: &Value) -> Result<()> {
    if !m["protected"].is_boolean() || !m["chat"]["protected"].is_boolean() {
        return Err(NETWORK);
    }
    match m.get("expiring") {
        // Older sidecars merged ttl_period into the message flag. Never treat
        // that ambiguous response as a non-expiring media source.
        None if m["protected"] == true => Err(EXPIRY_UNKNOWN),
        None | Some(Value::Bool(false)) => Ok(()),
        Some(Value::Bool(true)) => Err("限时消息禁止保存"),
        _ => Err(NETWORK),
    }
}
fn parse_media(m: &Value, browsing: bool) -> Result<Value> {
    check_message(m)?;
    let a = &m["media"];
    let ext = match (a["kind"].as_str(), a["mime"].as_str()) {
        (Some("photo" | "document"), Some("image/jpeg")) => "jpg",
        (Some("photo" | "document"), Some("image/png")) => "png",
        (Some("photo" | "document"), Some("image/webp")) => "webp",
        (Some("video" | "document"), Some("video/mp4")) => "mp4",
        (Some("video" | "document"), Some("video/webm")) => "webm",
        (Some("video" | "document"), Some("video/x-matroska")) => "mkv",
        (Some("animation" | "gif"), _) if browsing => "gif",
        (Some("audio" | "voice"), _) if browsing => "audio",
        (Some("video" | "video_note"), _) if browsing => "video",
        (Some("photo"), _) if browsing => "image",
        (Some("file" | "document"), _) if browsing => "file",
        _ => return Err("没有支持的图片或视频"),
    };
    let peer = m["chat"]["id"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|v| *v != 0)
        .ok_or("来源缺失")?;
    let id = m["id"].as_i64().filter(|v| *v > 0).ok_or("消息缺失")?;
    let size = a["size"]
        .as_u64()
        .filter(|v| *v > 0 && *v <= 8 << 30)
        .ok_or("文件大小不支持")?;
    let key = a["id"].as_str().ok_or("媒体标识缺失")?;
    let (kind, raw) = key.split_once(':').ok_or("媒体标识无效")?;
    let mid = raw
        .parse::<i64>()
        .ok()
        .filter(|n| *n != 0)
        .ok_or("媒体标识无效")?;
    if !matches!(kind, "photo" | "document") {
        return Err("媒体标识无效");
    }
    Ok(versions::decorate(
        m,
        json!({"peer":peer.to_string(),"message_id":id,"media_id":key,"size":size,"path":format!("{peer}/{id}_{kind}_{mid}.{ext}"),"poster":m["poster"].as_str().filter(|s|s.len()<=12288 && s.starts_with("/9j/")),"album":m["group_id"],"title":m["chat"]["title"],"caption":m["text"].as_str().unwrap_or_default().chars().take(100).collect::<String>()}),
    ))
}
mod filter;
mod layout;
use filter::Filter;
#[cfg(test)]
fn preview(text: &str, mut lookup: impl FnMut(&Link) -> Result<Vec<Value>>) -> Result<Value> {
    filtered_preview(text, &Filter::all(), &mut lookup)
}
fn filtered_preview(
    text: &str,
    filter: &Filter,
    mut lookup: impl FnMut(&Link) -> Result<Vec<Value>>,
) -> Result<Value> {
    if text.len() > 65536 || text.lines().count() > 100 {
        return Err("每次最多 100 行、64 KiB");
    }
    let mut seen = HashSet::new();
    let mut files = HashSet::new();
    let mut rows = Vec::new();
    let mut total = 0u64;
    let mut waiting = false;
    for (i, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let mut skip = |reason: &str| rows.push(json!({"line":i+1,"reason":reason}));
        let Some(link) = parse(line) else {
            skip("无效或不支持的消息链接");
            continue;
        };
        if !seen.insert(link.clone()) {
            skip("重复链接");
            continue;
        }
        if waiting {
            skip("平台等待，未发起请求");
            continue;
        }
        let list = match lookup(&link) {
            Ok(v) => v,
            Err(PLATFORM_WAIT) => {
                waiting = true;
                skip("平台等待，请稍后继续");
                continue;
            }
            Err(e) => {
                skip(e);
                continue;
            }
        };
        for m in list {
            let mut row = match filter.select(&m) {
                Ok(v) => v,
                Err(e) => json!({"reason":e}),
            };
            if let Some(path) = row["path"].as_str() {
                if files.insert(path.to_owned()) {
                    total += row["size"].as_u64().unwrap()
                } else {
                    row = json!({"reason":"重复媒体来源"})
                }
            }
            row["line"] = json!(i + 1);
            rows.push(row);
        }
    }
    if rows.is_empty() {
        return Err("请至少输入一条消息链接");
    }
    Ok(json!({"rows":rows,"bytes":total,"count":files.len()}))
}
fn group_id(raw: &str) -> Result<()> {
    let digits = raw.strip_prefix('-').ok_or("群组编号无效")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err("群组编号无效");
    }
    let value = raw.parse::<i64>().map_err(|_| "群组编号无效")?;
    if value >= 0 || value.to_string() != raw {
        return Err("群组编号无效");
    }
    Ok(())
}
fn preview_mode(
    text: &str,
    group: Option<&str>,
    before: Option<i32>,
) -> Result<Option<history::Candidate>> {
    match group {
        Some(peer) => {
            if !text.trim().is_empty() {
                return Err("群组预览不接受消息链接文本");
            }
            group_id(peer)?;
            Ok(Some(history::Candidate::new(before)?))
        }
        None if before.is_some() => Err("翻页位置仅用于群组预览"),
        None => Ok(None),
    }
}
fn group_result(rows: Vec<Value>, skipped: usize, next: Option<i32>) -> Result<Value> {
    let mut files = HashSet::new();
    let mut total = 0u64;
    let mut output = Vec::new();
    let mut skipped = skipped;
    for mut row in rows {
        let path = row["path"].as_str().ok_or("预览行无效")?.to_owned();
        if !files.insert(path) {
            skipped += 1;
            continue;
        }
        total = total
            .checked_add(row["size"].as_u64().ok_or("预览大小无效")?)
            .ok_or("预览大小无效")?;
        row["line"] = json!(output.len() + 1);
        output.push(row);
    }
    Ok(json!({
        "rows": output,
        "bytes": total,
        "count": files.len(),
        "next": next,
        "skipped": skipped,
    }))
}
fn group_preview(
    app: &tauri::AppHandle,
    proxy: &str,
    peer: &str,
    candidate: history::Candidate,
    filter: &Filter,
    idle: bool,
    visit: Option<&str>,
) -> Result<(Value, PathBuf, u64)> {
    let (db, user, root) = download::context(app)?;
    let id = peer.parse::<i64>().map_err(|_| "群组编号无效")?;
    let scope @ (generation, revision, epoch) = db.browse_scope(user, id, visit, idle)?;
    let check = || {
        if idle
            && (!cadence::index_allowed()
                || db.sync_paused(user, id).map_err(|_| "同步状态不可用")?)
        {
            return Err("后台索引已暂停");
        }
        if db.browse_scope(user, id, visit, idle)? != scope {
            return Err("跟踪状态已变更");
        }
        Ok(())
    };
    let before = candidate.request(peer)["page"]["cursor"]
        .as_i64()
        .filter(|n| *n > 0)
        .map(|n| n as i32);
    use crate::storage::dispatch::{self, Work};
    let mut permit = if idle {
        if before.is_some() {
            return Err("预热不允许翻页");
        }
        dispatch::warm(&db, user, id, Work::First)?
    } else {
        dispatch::direct(
            id,
            if before.is_some() {
                Work::Water
            } else {
                Work::Screen
            },
        )?
    };
    let cancelled = permit.cancellation();
    let guard = || {
        if cancelled.load(std::sync::atomic::Ordering::Acquire) {
            return Err("预热请求已失效");
        }
        check()
    };
    let (data, path, owner) = browse::with_guarded_worker(
        app,
        proxy.to_owned(),
        peer,
        guard,
        idle,
        |worker, path, owner| {
            if owner != user as u64 || path.to_str() != Some(root.as_str()) {
                return Err("账号或目录已改变");
            }
            let ticket = db.catalog_ticket(user, id).map_err(|_| "本地索引不可用")?;
            check()?;
            if ticket.epoch != epoch
                || (visit.is_none() && db.check_tracked_page(ticket, generation, revision).is_err())
            {
                return Err("跟踪状态已变更");
            }
            let progress = db.catalog_progress(ticket).map_err(|_| "索引已变更")?;
            permit.before_send(check)?;
            let mut measured = 0;
            let data = access::history_receipt(
                worker,
                &db,
                user,
                peer,
                candidate.request(peer),
                |receipt| {
                    measured = receipt.measured();
                    if idle && let Ok(mut d) = crate::storage::dispatch::SHARED.lock() {
                        d.idle_metadata(user, generation, receipt, std::time::Instant::now());
                    }
                },
            )
            .inspect_err(|_| permit.failed())?;
            permit.success(measured);
            permit.current(check)?;
            let mut committed = ticket;
            if before.is_some() && before != progress.next.and_then(|v| v.checked_add(1)) {
                crate::journal::Event::CursorChanged.skipped();
            } else if let Some((page, rows)) = intake::scanned_page(ticket, data.clone(), before)? {
                // A lower refreshed head can mean a deleted newest message. Do not
                // regress coverage; let explicit history probes resolve it instead.
                if before.is_some()
                    || progress
                        .covered
                        .first()
                        .is_none_or(|s| page.scanned.hi >= s.hi)
                {
                    committed = permit.current(|| {
                        db.catalog_commit_preview(ticket, page, rows)
                            .inspect_err(|_| crate::journal::Event::CommitFailed.status(false))
                            .map_err(|_| "收录失败或页面已过期")
                    })?;
                }
            } else if before.is_some() {
                crate::journal::Event::MissingBoundary.skipped();
            }
            if !idle && visit.is_none() && before.is_none() && progress.rows > 0 {
                committed = intake::review_history(&db, committed, generation, revision, |req| {
                    browse::read(app, worker, req)
                })?;
            }
            if !idle && visit.is_none() && before.is_none() {
                intake::count_hint(&db, committed, generation, revision, worker)?;
            }
            Ok((data, path.to_owned(), owner))
        },
    )?;
    permit.current(check)?;
    let newest = data["items"][0]["id"].clone();
    let page = candidate.page(peer, data, filter)?;
    let mut result = group_result(page.rows, page.skipped.len(), page.next)?;
    result["newest"] = newest;
    Ok((result, path, owner))
}
fn store_plan(
    app: &tauri::AppHandle,
    mut result: Value,
    connected: Option<(PathBuf, u64)>,
    proxy: String,
) -> Result<Value> {
    use tauri::Manager;
    let plans = app.state::<Plans>();
    let mut current = plans.0.lock().map_err(|_| "预览状态异常")?;
    *current = None;
    if let Some((root, user)) = connected {
        result["root"] = json!(root);
        if result["count"] != 0 {
            let plan = download::Plan::new(user, root, proxy, &result)?;
            result["ticket"] = json!(plan.ticket);
            *current = Some(plan);
        }
    }
    Ok(result)
}
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Keep the existing flat Tauri preview_links IPC fields"
)]
pub async fn preview_links(
    app: tauri::AppHandle,
    proxy: String,
    text: String,
    formats: Vec<String>,
    min_bytes: u64,
    max_bytes: u64,
    layout: String,
    group: Option<String>,
    before: Option<i32>,
    download_quality: Option<String>,
    idle: Option<bool>,
    visit: Option<String>,
) -> Result<Value> {
    let filter = if group.is_some() {
        Filter::browsing()
    } else {
        Filter::new(formats, min_bytes, max_bytes)?
            .with_layout(layout)?
            .with_quality(download_quality.as_deref())?
    };
    let candidate = preview_mode(&text, group.as_deref(), before)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(peer) = group {
            let candidate = candidate.ok_or("群组编号无效")?;
            let (mut result, root, _) = group_preview(
                &app,
                &proxy,
                &peer,
                candidate,
                &filter,
                idle == Some(true),
                visit.as_deref(),
            )?;
            result["root"] = json!(root);
            return Ok(result);
        }
        let (db, user) = download::account_store(&app)?;
        if db.cooling(user).map_err(|_| "冷却状态异常")? {
            return Err("平台等待尚未结束");
        }
        let mut cooldown = None;
        let mut connection = std::cell::OnceCell::new();
        let result = filtered_preview(&text, &filter, |link| {
            let connected = connection.get_or_init(|| {
                browse::standalone(|| crate::workspace::connect(app.clone(), proxy.clone()))
            });
            if let Err(e) = connected {
                return Err(*e);
            }
            let (w, _, _) = connection.get_mut().unwrap().as_mut().unwrap();
            let result = resolve(w, link);
            if matches!(result, Err(PLATFORM_WAIT)) {
                cooldown = Some(download::wait_seconds(w));
            }
            result
        })?;
        if let Some(seconds) = cooldown {
            db.scan_wait(user, seconds).map_err(|_| "保存冷却失败")?;
        }
        let connected = connection
            .into_inner()
            .and_then(|result| result.ok())
            .map(|(_, root, user)| (root, user));
        store_plan(&app, result, connected, proxy)
    })
    .await
    .map_err(|_| "预览任务异常")?
}
#[cfg(test)]
mod tests;

pub(crate) const NETWORK: &str = "网络或引擎连接中断";
pub(crate) fn transient(code: &str) -> bool {
    matches!(
        code,
        "network"
            | "rpc_timeout"
            | "transport"
            | "dc_timeout"
            | "resolve_timeout"
            | "part_network_exhausted"
            | "part_recovery_interrupted"
    )
}
fn ipc_failure(error: crate::ipc::Failure) -> &'static str {
    use crate::ipc::Failure;
    match error {
        Failure::Timeout | Failure::Disconnected => NETWORK,
        _ => "引擎请求或响应异常",
    }
}
