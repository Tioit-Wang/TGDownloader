use super::*;
use crate::storage::{
    Stream,
    bot::Pending,
    scan::{Page, Progress},
};
use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
use tauri::ipc::Channel;

// One active account. Cancellation remains latched until the worker has exited.
static STATE: AtomicU8 = AtomicU8::new(0);
struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        STATE.store(0, SeqCst)
    }
}
#[tauri::command]
pub fn cancel_scan() -> bool {
    STATE.compare_exchange(1, 2, SeqCst, SeqCst).is_ok()
}

const PAGE_LIMIT: i64 = 10;
fn within_budget(start: i64, current: i64) -> bool {
    (0..PAGE_LIMIT).contains(&(current - start))
}

#[derive(Clone, Copy)]
struct Range {
    ascending: bool,
    first: i32,
    last: i32,
    from: i64,
    to: i64,
    recent: i64,
}
fn positive_id(v: &Value) -> Result<i32> {
    v.as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or("消息编号无效")
}
impl Range {
    fn parse(v: &Value) -> Result<Self> {
        let mut r = Self {
            ascending: v["ascending"].as_bool().ok_or("顺序无效")?,
            first: 1,
            last: 0,
            from: 0,
            to: i64::MAX,
            recent: 0,
        };
        match v["mode"].as_str() {
            Some("all") if v["confirmAll"] == true => (),
            Some("week" | "month") if !r.ascending => (),
            Some("incremental") if r.ascending => (),
            Some("messages") if v["replay"] == true && v["ascending"] != true => {
                return Err("复扫须按编号升序");
            }
            Some("messages") => {
                r.first = positive_id(&v["start"])?;
                r.last = positive_id(&v["end"])?;
                if r.first > r.last {
                    return Err("消息范围倒置");
                }
            }
            Some("dates") => {
                r.from = v["start"].as_i64().ok_or("起始日期无效")?;
                r.to = v["end"].as_i64().ok_or("结束日期无效")?;
                if r.from < 0 || r.to < r.from {
                    return Err("日期范围无效");
                }
            }
            Some("recent") if !r.ascending => r.recent = positive_id(&v["count"])? as i64,
            _ => return Err("请选择扫描范围；全部历史需确认，最近 N 条按新到旧读取"),
        }
        Ok(r)
    }
    fn request(&self, peer: &str, p: Progress) -> Value {
        let cursor = if self.ascending {
            p.cursor.max(self.first)
        } else {
            p.cursor
        };
        let limit = if self.recent > 0 {
            (self.recent - p.seen).min(32)
        } else {
            32
        };
        json!({"method":"history","peer":peer,"page":{"cursor":cursor,"end":self.last,"ascending":self.ascending,"limit":limit}})
    }
    fn page(&self, peer: &str, p: Progress, data: Value, filter: &Filter) -> Result<Page> {
        let request = self.request(peer, p);
        let items = data["items"]
            .as_array()
            .filter(|a| a.len() as i64 <= request["page"]["limit"].as_i64().unwrap())
            .ok_or("历史页大小无效")?;
        let mut next = match data.get("next_cursor") {
            Some(Value::Null) => None,
            Some(v) => Some(positive_id(v)?),
            None => return Err("缺少历史游标"),
        };
        let mut prev = if self.ascending {
            p.cursor.max(self.first) - 1
        } else {
            p.cursor
        };
        let mut rows = vec![];
        let mut skipped = vec![];
        let mut done = false;
        for m in items {
            let id = positive_id(&m["id"])?;
            if m["chat"]["id"] != peer
                || (self.last > 0 && id > self.last)
                || (if self.ascending {
                    id <= prev
                } else {
                    prev != 0 && id >= prev
                })
            {
                return Err("历史消息来源或顺序异常");
            }
            prev = id;
            if id < self.first {
                done = true;
                continue;
            }
            let date = m["date"].as_i64().ok_or("缺少消息日期")?;
            if !self.ascending && id == self.first {
                done = true;
            }
            if !(self.from..=self.to).contains(&date) {
                skipped.push((id, "日期不匹配".into()));
                continue;
            }
            match filter.select(m) {
                Ok(row) => rows.push(row),
                // Do not commit a gap when an older engine cannot distinguish TTL.
                Err(EXPIRY_UNKNOWN) => return Err(EXPIRY_UNKNOWN),
                Err(reason) => skipped.push((id, reason.into())),
            }
        }
        if let Some(n) = next {
            if (self.ascending && (n <= prev || n <= p.cursor.max(self.first)))
                || (!self.ascending
                    && ((p.cursor != 0 && n >= p.cursor) || (prev != 0 && n > prev)))
            {
                return Err("历史游标未推进");
            }
            if !self.ascending && n <= self.first {
                done = true
            }
        }
        if done || (self.recent > 0 && p.seen + items.len() as i64 >= self.recent) {
            next = None
        }
        Ok(Page {
            next,
            rows,
            skipped,
        })
    }
}
#[derive(Clone, Copy)]
pub(super) struct Candidate {
    range: Range,
    progress: Progress,
}
impl Candidate {
    pub(super) fn new(before: Option<i32>) -> Result<Self> {
        let cursor = match before {
            None => 0,
            Some(value) if value > 0 => value,
            Some(_) => return Err("翻页位置无效"),
        };
        Ok(Self {
            range: Range {
                ascending: false,
                first: 1,
                last: 0,
                from: 0,
                to: i64::MAX,
                recent: 0,
            },
            progress: Progress {
                cursor,
                ..Progress::default()
            },
        })
    }
    pub(super) fn request(&self, peer: &str) -> Value {
        self.range.request(peer, self.progress)
    }
    pub(super) fn page(&self, peer: &str, data: Value, filter: &Filter) -> Result<Page> {
        self.range.page(peer, self.progress, data, filter)
    }
}
impl Range {
    fn anchored(
        mut self,
        options: &Value,
        db: &crate::storage::Store,
        stream: &Stream,
        now: i64,
    ) -> Result<Self> {
        let days = match options["mode"].as_str() {
            Some("week") => 7,
            Some("month") => 30,
            _ => return Ok(self),
        };
        self.to = db
            .scan_anchor(stream.clone(), now)
            .map_err(|_| "首次同步时间保存失败")?;
        self.from = self.to - days * 86400;
        Ok(self)
    }
}
pub mod subscriptions;
fn media_filter(options: &Value) -> Result<Filter> {
    let formats = serde_json::from_value(options["formats"].clone()).map_err(|_| "格式无效")?;
    Filter::new(
        formats,
        options["minBytes"].as_u64().ok_or("大小无效")?,
        options["maxBytes"].as_u64().ok_or("大小无效")?,
    )?
    .with_layout(options["layout"].as_str().ok_or("缺少分类模板")?.into())?
    .with_quality(
        options
            .get("downloadQuality")
            .map(|v| v.as_str().ok_or("下载画质无效"))
            .transpose()?,
    )
}
#[tauri::command]
pub async fn scan_history(
    app: tauri::AppHandle,
    proxy: String,
    peers: Vec<String>,
    options: Value,
    events: Channel<Value>,
) -> Result<Value> {
    STATE
        .compare_exchange(0, 1, SeqCst, SeqCst)
        .map_err(|_| "扫描正在运行")?;
    let guard = Guard;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let (db, user, root) = download::context(&app)?;
        let mut run = None;
        let mut subscription = None;
        let (peers, options) = if options["mode"] == "subscription" {
            let id = options["id"].as_i64().ok_or("订阅编号无效")?;
            let revision = options["revision"].as_i64().ok_or("订阅版本无效")?;
            let (key, peer, rules) = db
                .begin_sync(user, id, revision, root.clone())
                .map_err(|_| "请核对订阅目录、暂停状态和版本后重试")?;
            run = Some(key);
            subscription = Some(id);
            (vec![peer], rules)
        } else {
            (peers, options)
        };
        execute(
            app,
            db,
            user,
            ScanRequest {
                root,
                proxy,
                peers,
                options,
                run,
                subscription,
                pending: None,
                events: Some(events),
            },
        )
        .map_err(remote::Failure::message)
    })
    .await
    .map_err(|_| "扫描线程中断")?
}

fn remote_range_options(start: i32, end: i32, quality: &str) -> Value {
    let mut options = json!({"mode":"messages","ascending":true,"start":start,"end":end,"formats":["jpg","png","webp","mp4","webm","mkv"],"minBytes":0,"maxBytes":8u64<<30,"layout":super::layout::LEGACY});
    // Preserve the scope (and cursor) of old main-file range scans.
    if quality != "original" {
        options["downloadQuality"] = json!(quality);
    }
    options
}

pub(super) fn remote_scan(
    app: tauri::AppHandle,
    db: std::sync::Arc<crate::storage::Store>,
    user: i64,
    root: String,
    proxy: String,
    command: super::remote::Command,
    pending: Pending,
) -> remote::Outcome<Value> {
    use super::remote::Command;
    STATE
        .compare_exchange(0, 1, SeqCst, SeqCst)
        .map_err(|_| "扫描正在运行")?;
    let _guard = Guard;
    let (peers, options, run, subscription) = match command {
        Command::Range(peer, start, end) => {
            let options = remote_range_options(start, end, &pending.quality);
            (vec![peer], options, None, None)
        }
        Command::Sync(id) => {
            let revision = super::remote::revision(&db, user, &root, id)?;
            let (key, peer, rules) = db
                .begin_remote_sync(pending.clone(), id, revision, root.clone())
                .map_err(|_| "订阅状态已改变，请核对后重试")?;
            (vec![peer], rules, Some(key), Some(id))
        }
        _ => return Err("扫描命令无效".into()),
    };
    execute(
        app,
        db,
        user,
        ScanRequest {
            root,
            proxy,
            peers,
            options,
            run,
            subscription,
            pending: Some(pending),
            events: None,
        },
    )
}
struct ScanRequest {
    root: String,
    proxy: String,
    peers: Vec<String>,
    options: Value,
    run: Option<i64>,
    subscription: Option<i64>,
    pending: Option<Pending>,
    events: Option<Channel<Value>>,
}
fn scan_targets(
    db: &crate::storage::Store,
    user: i64,
    mut peers: Vec<String>,
) -> Result<Vec<String>> {
    peers.retain(|peer| super::access::scan_guard(db, user, peer).is_ok());
    if peers.is_empty() {
        return Err("没有可访问的扫描目标");
    }
    Ok(peers)
}

fn scan_page(
    w: &mut Worker,
    db: &crate::storage::Store,
    user: i64,
    peer: &str,
    request: Value,
) -> Result<Value> {
    super::access::scan_guard(db, user, peer)?;
    if request["method"] == "messages" && request["peer"] == peer {
        // A missing replay message is not group-level permission evidence.
        query(w, request)
    } else {
        super::access::history(w, db, user, peer, request)
    }
}

fn execute(
    app: tauri::AppHandle,
    db: std::sync::Arc<crate::storage::Store>,
    user: i64,
    request: ScanRequest,
) -> remote::Outcome<Value> {
    let ScanRequest {
        root,
        proxy,
        peers,
        options,
        run,
        subscription,
        pending,
        events,
    } = request;
    let mut total = 0;
    let result = (|| -> Result<Value> {
        let base = Range::parse(&options)?;
        let replay = options["replay"] == true;
        if replay
            && (subscription.is_some()
                || options["mode"] != "messages"
                || peers.len() != 1
                || base.last - base.first >= 32)
        {
            return Err("复扫仅支持单个群组且最多 32 条连续消息编号");
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "系统时间无效")?
            .as_secs() as i64;
        let only_new = options["mode"] == "incremental";
        let filter = media_filter(&options)?;
        if peers.is_empty()
            || peers.len() > 100
            || peers.iter().collect::<HashSet<_>>().len() != peers.len()
        {
            return Err("请选择 1 至 100 个不同群组");
        }
        if db.cooling(user).map_err(|_| "冷却状态异常")? {
            return Err("平台等待尚未结束");
        }
        let requested = peers.len();
        let peers = scan_targets(&db, user, peers)?;
        let (mut w, path, owner) = super::browse::standalone(|| {
            if events.is_none() {
                crate::workspace::connect_root(
                    crate::workspace::data_dir(&app)?,
                    proxy,
                    root.clone().into(),
                )
            } else {
                crate::workspace::connect(app, proxy)
            }
        })?;
        if owner != user as u64 || path.to_str() != Some(&root) {
            return Err("账号或目录已变更");
        }
        let peers = super::access::scan_groups(&mut w, &db, user, &peers)?;
        let blocked = requested - peers.len();
        let scope = match subscription {
            None if replay => json!([
                "replay-v1",
                root,
                options,
                getrandom::u64().map_err(|_| "无法建立复扫批次")?
            ]),
            Some(id) => json!(["subscription-v1", id, root, options]),
            None => json!(["history-v1", root, options]),
        }
        .to_string();
        let mut limited = 0;
        for peer in peers {
            let lanes = match (subscription, only_new) {
                (Some(_), false) => &[true, false][..],
                (_, true) => &[true],
                _ => &[false],
            };
            let mut capped = false;
            for &incremental in lanes {
                let stream = Stream {
                    account: user,
                    peer: peer.parse().map_err(|_| "会话编号无效")?,
                    scope: scope.clone(),
                    incremental,
                };
                let range = if incremental {
                    Range::parse(&json!({"mode":"incremental","ascending":true}))?
                } else {
                    base.anchored(&options, &db, &stream, now)?
                };
                let mut p = db
                    .scan_progress(stream.clone())
                    .map_err(|_| "读取扫描位置失败")?;
                let initial_pages = match &pending {
                    Some(key) => db
                        .remote_scan_start(key.clone(), incremental, p.pages)
                        .map_err(|_| "保存远程扫描进度失败")?,
                    None => p.pages,
                };
                let budget = PAGE_LIMIT / lanes.len() as i64;
                if !p.done && p.pages - initial_pages >= budget {
                    capped = true;
                }
                while !p.done
                    && within_budget(initial_pages, p.pages)
                    && p.pages - initial_pages < budget
                {
                    if STATE.load(SeqCst) != 1 {
                        return Err("扫描已取消，已提交的页面已保留");
                    }
                    let request = if replay {
                        json!({"method":"messages","peer":peer,"ids":(base.first..=base.last).collect::<Vec<_>>()})
                    } else if incremental && p.cursor == 0 {
                        baseline_request(&peer)
                    } else {
                        range.request(&peer, p)
                    };
                    let response = scan_page(&mut w, &db, user, &peer, request);
                    let mut stop = false;
                    let page = match response {
                        Ok(data) if replay => base.replay(&peer, data, &filter)?,
                        Ok(data) if incremental => {
                            let (page, finished) = range.increment(&peer, p, data, &filter)?;
                            stop = finished;
                            let Some(page) = page else { break };
                            page
                        }
                        Ok(data) => range.page(&peer, p, data, &filter)?,
                        Err(e @ "无权限或会话不可访问") => {
                            stop = true;
                            Page {
                                next: None,
                                rows: vec![],
                                skipped: vec![(0, e.into())],
                            }
                        }
                        Err(PLATFORM_WAIT) => {
                            db.scan_wait(user, download::wait_seconds(&mut w))
                                .map_err(|_| "保存冷却失败")?;
                            return Err("平台等待，请稍后继续扫描");
                        }
                        Err(e) => return Err(e),
                    };
                    if STATE.load(SeqCst) != 1 {
                        return Err("扫描已取消，已提交的页面已保留");
                    }
                    if subscription.is_some()
                        && page.skipped.first().is_some_and(|(id, _)| *id == 0)
                    {
                        return Err("会话不可访问，未推进订阅进度");
                    }
                    super::access::scan_guard(&db, user, &peer)?;
                    let skipped = page.skipped.len();
                    let reason = page.skipped.first().map(|(_, reason)| reason.clone());
                    let (saved, added) = db
                        .save_scan(stream.clone(), root.clone(), p, page)
                        .map_err(|_| "扫描页未提交，请重试")?;
                    total += added;
                    p = saved;
                    if let Some(events) = &events {
                        events.send(json!({"peer":peer,"seen":p.seen,"pages":p.pages,"added":total,"skipped":skipped,"reason":reason,"done":p.done})).map_err(|_|"窗口已关闭")?;
                    }
                    if stop {
                        break;
                    }
                    if !p.done && p.pages - initial_pages >= budget {
                        capped = true;
                    }
                }
            }
            if capped {
                limited += 1;
            }
        }
        Ok(json!({"added":total,"limited":limited,"blocked":blocked}))
    })();
    if let Some(key) = run {
        let label = match &result {
            Ok(v) if v["limited"] != 0 => "本轮达到上限，可继续",
            Ok(_) => "本轮完成",
            Err(e) => *e,
        };
        match pending {
            Some(pending) => db.end_remote_sync(pending, key, label, total),
            None => db.end_sync(user, key, label, total),
        }
        .map_err(remote::Failure::Retry)?;
    }
    result.map_err(remote::Failure::Reply)
}

static LAUNCH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
fn launch() -> String {
    LAUNCH
        .get_or_init(|| format!("{}-{:?}", std::process::id(), std::time::SystemTime::now()))
        .clone()
}
fn clock() -> Result<i64> {
    Ok(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "系统时间无效")?
        .as_secs() as i64)
}

fn tick(app: &tauri::AppHandle) -> Result<()> {
    if !crate::workspace::data_dir(app)?.join("tasks.db").is_file() {
        return Ok(());
    }
    if STATE.compare_exchange(0, 1, SeqCst, SeqCst).is_err() {
        return Ok(());
    }
    let _guard = Guard;
    let (db, user) = download::account_store(app)?;
    let Some(due) = db
        .claim_due(user, clock()?, launch())
        .map_err(|_| "读取调度失败")?
    else {
        return Ok(());
    };
    execute(
        app.clone(),
        db,
        user,
        ScanRequest {
            root: due.root,
            proxy: due.proxy,
            peers: vec![due.peer],
            options: due.options,
            run: Some(due.run),
            subscription: Some(due.id),
            pending: None,
            events: None,
        },
    )
    .map_err(remote::Failure::message)?;
    Ok(())
}
pub fn start_scheduler(app: tauri::AppHandle) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("subscription-scheduler".into())
        .spawn(move || {
            loop {
                if let Err(message) = tick(&app) {
                    eprintln!("订阅调度：{message}");
                }
                std::thread::sleep(Duration::from_secs(15));
            }
        })?;
    Ok(())
}

fn baseline_request(peer: &str) -> Value {
    json!({"method":"history","peer":peer,"page":{"cursor":0,"end":0,"ascending":false,"limit":1}})
}

impl Range {
    fn increment(
        &self,
        peer: &str,
        p: Progress,
        data: Value,
        filter: &Filter,
    ) -> Result<(Option<Page>, bool)> {
        let items = data["items"].as_array().ok_or("增量页缺少消息列表")?;
        if p.cursor == 0 {
            let next = match items.as_slice() {
                [] if data.get("next_cursor") == Some(&Value::Null) => 1,
                [m] if m["chat"]["id"] == peer
                    && data
                        .get("next_cursor")
                        .is_some_and(|v| v.is_null() || positive_id(v).is_ok()) =>
                {
                    positive_id(&m["id"])?
                        .checked_add(1)
                        .ok_or("消息编号超出范围")?
                }
                _ => return Err("无法确定最新消息，未设置增量起点"),
            };
            return Ok((
                Some(Page {
                    next: Some(next),
                    rows: vec![],
                    skipped: vec![],
                }),
                true,
            ));
        }
        let last = items.last().map(|m| positive_id(&m["id"])).transpose()?;
        let mut page = self.page(peer, p, data, filter)?;
        let finished = page.next.is_none();
        if finished {
            let Some(id) = last else {
                return Ok((None, true));
            };
            page.next = Some(id.checked_add(1).ok_or("消息编号超出范围")?);
        }
        Ok((Some(page), finished))
    }
}

impl Range {
    fn replay(&self, peer: &str, data: Value, filter: &Filter) -> Result<Page> {
        let items = data
            .as_array()
            .filter(|a| a.len() == (self.last - self.first + 1) as usize)
            .ok_or("复扫返回不完整，未提交")?;
        let mut page = Page {
            next: None,
            rows: vec![],
            skipped: vec![],
        };
        for (id, m) in (self.first..=self.last).zip(items) {
            if m.is_null() {
                page.skipped.push((id, "消息已删除或不可见".into()));
                continue;
            }
            if m["id"] != id || m["chat"]["id"] != peer {
                return Err("复扫消息来源或顺序异常");
            }
            match filter.select(m) {
                Ok(row) => page.rows.push(row),
                Err(EXPIRY_UNKNOWN) => return Err(EXPIRY_UNKNOWN),
                Err(reason) => page.skipped.push((id, reason.into())),
            }
        }
        Ok(page)
    }
}
#[cfg(test)]
mod tests;

#[test]
fn bot_range_quality_and_original_cursor_compatibility() {
    let msg = json!({"id":7,"date":123,"protected":false,"chat":{"id":"-10","protected":false},
        "media":{"kind":"video","mime":"video/mp4","id":"document:1","size":500,"width":1920,"height":1080,
        "variants":[{"media_id":"document:2","size":200,"width":1280,"height":720}]}});
    for (quality, bytes) in [
        ("original", 500),
        ("720", 200),
        ("best", 500),
        ("smallest", 200),
    ] {
        let opts = remote_range_options(7, 9, quality);
        assert_eq!(opts.get("downloadQuality").is_none(), quality == "original");
        let page = Range::parse(&opts)
            .unwrap()
            .page(
                "-10",
                Progress::default(),
                json!({"items":[msg],"next_cursor":null}),
                &media_filter(&opts).unwrap(),
            )
            .unwrap();
        assert_eq!(page.rows[0]["size"], bytes);
    }
}
