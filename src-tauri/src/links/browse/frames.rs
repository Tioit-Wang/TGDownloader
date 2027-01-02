//! Pin one checked reader for a bounded cover decode, never the player slot.
use super::*;
use std::sync::Arc;
use tauri::http::{Method, Request, Response};

const LIMIT: usize = 8;
const TTL: Duration = Duration::from_secs(15);
const STALE: &str = "封面取帧已失效";
const BUSY: &str = "封面取帧忙";
static OPENING: Mutex<()> = Mutex::new(());
static CURRENT: Mutex<Option<Arc<Frame>>> = Mutex::new(None);

struct Source {
    account: i64,
    root: String,
    scope: (i64, i64, i64),
    visit: Option<String>,
    proxy: String,
    peer: String,
    group: i64,
    choice: Choice,
}

impl Source {
    fn check(&self, app: &tauri::AppHandle) -> Result<()> {
        let (db, user, root) = download::context(app)?;
        if user != self.account
            || root != self.root
            || db.browse_scope(user, self.group, self.visit.as_deref(), false)? != self.scope
            || db.cooling(user).map_err(|_| "冷却状态异常")?
        {
            return Err(STALE);
        }
        super::super::access::guard(&db, user, &self.peer)
    }

    fn part(&self, app: &tauri::AppHandle, worker: &mut Worker, id: i64, at: u64) -> Result<Value> {
        let check = || {
            self.check(app)?;
            owns(id).then_some(()).ok_or(STALE)
        };
        let mut permit = dispatch::try_direct(self.group, Work::Cover(0))?.ok_or(BUSY)?;
        let c = &self.choice;
        let req = json!({"method":"video_part","peer":self.peer,"message_id":c.message_id,"media_id":c.media_id,"size":c.size,"offset":at});
        permit.before_send(check)?;
        let data = read(app, worker, req).inspect_err(|_| permit.failed())?;
        // Charge the receipt even when cancelled during the read.
        let Some(bytes) = data["fetchedBytes"]
            .as_u64()
            .filter(|n| *n <= (c.size - at).min(PART))
        else {
            permit.failed();
            return Err("取帧计量异常");
        };
        permit.success(bytes);
        permit.current(check)?;
        Ok(data)
    }
}

struct Frame {
    id: i64,
    born: Instant,
    source: Source,
    mime: &'static str,
    reader: Mutex<(Worker, Cache)>,
    _pin: session::ReadGuard<'static>,
}

#[derive(Default)]
struct Cache {
    attempts: usize,
    blocks: Vec<(u64, Vec<u8>)>,
}
impl Cache {
    fn block(
        &mut self,
        offset: u64,
        size: u64,
        fetch: impl FnOnce() -> Option<Value>,
    ) -> Option<&[u8]> {
        if let Some(i) = self.blocks.iter().position(|(at, _)| *at == offset) {
            return Some(&self.blocks[i].1);
        }
        if self.attempts >= LIMIT {
            return None;
        }
        // Reserve before I/O: failed reads must not provide an unlimited retry loop.
        self.attempts += 1;
        let mut block = None;
        video_block(&mut block, offset, size, None, fetch)?;
        self.blocks.push(block?);
        Some(&self.blocks.last()?.1)
    }
}

fn current(id: i64) -> Option<Arc<Frame>> {
    let slot = CURRENT.lock().ok()?;
    slot.as_ref()
        .filter(|f| f.id == id && f.born.elapsed() < TTL)
        .cloned()
}
pub(super) fn owns(id: i64) -> bool {
    current(id).is_some()
}

fn release(id: i64) {
    // Dropping a reader acquires SESSION. Never drop it under CURRENT.
    let retired = CURRENT
        .lock()
        .ok()
        .and_then(|mut slot| slot.take_if(|f| f.id == id));
    drop(retired);
}

fn validate(c: &Choice, peer: &str, message: &Value) -> Result<&'static str> {
    let row = super::super::media(&resolve_version(message, &c.media_id)?)?;
    if row["peer"] != peer
        || row["message_id"] != c.message_id
        || row["media_id"] != c.media_id
        || row["size"] != c.size
    {
        return Err(STALE);
    }
    mime(&row).ok_or(STALE)
}

fn eligible(size: u64) -> bool {
    size > LIMIT as u64 * PART && size <= 8u64 << 30
}

#[tauri::command]
#[expect(clippy::too_many_arguments, reason = "Flat Tauri frame IPC")]
pub async fn preview_frame(
    app: tauri::AppHandle,
    proxy: String,
    peer: Option<String>,
    message: Option<i32>,
    media: Option<String>,
    size: Option<u64>,
    visit: Option<String>,
    close: Option<i64>,
) -> Result<i64> {
    // Close never queues behind dispatch, metadata or an in-flight block.
    if let Some(id) = close {
        release(id);
        return Ok(0);
    }
    let id = tauri::async_runtime::spawn_blocking(move || {
        let _opening = OPENING.try_lock().map_err(|_| BUSY)?;
        if CURRENT
            .lock()
            .map_err(|_| BUSY)?
            .as_ref()
            .is_some_and(|f| f.born.elapsed() < TTL)
        {
            return Err(BUSY);
        }
        let peer = peer.ok_or(STALE)?;
        group_id(&peer)?;
        let group = peer.parse::<i64>().map_err(|_| STALE)?;
        let choice = Choice {
            message_id: message.ok_or(STALE)?,
            media_id: media.filter(|s| s.starts_with("document:")).ok_or(STALE)?,
            size: size
                .filter(|n| eligible(*n))
                .ok_or("视频大小不符合受限取帧条件")?,
            photo: None,
            identity: None,
        };
        choice.cover_request(&peer)?;
        let (db, account, root) = download::context(&app)?;
        let scope = db.browse_scope(account, group, visit.as_deref(), false)?;
        let source = Source {
            account,
            root,
            scope,
            visit,
            proxy,
            peer,
            group,
            choice,
        };
        let mut permit = dispatch::try_direct(group, Work::Cover(0))?.ok_or(BUSY)?;
        let check = || source.check(&app);
        let meta = METADATA.lock().map_err(|_| BUSY)?;
        let (mut worker, path, owner, _) = open(
            &app,
            source.proxy.clone(),
            &source.peer,
            Default::default(),
            check,
            false,
            None,
        )?;
        if owner != account as u64 || path.to_str() != Some(&source.root) {
            return Err(STALE);
        }
        let pin = session::ReadGuard::register(&SESSION, &worker, owner, &path, &source.proxy)?;
        drop(meta);
        permit.before_send(check)?;
        let req = json!({"method":"messages","peer":source.peer,"ids":[source.choice.message_id]});
        let data = read(&app, &mut worker, req).inspect_err(|_| permit.failed())?;
        permit.current(check)?;
        let mime = validate(&source.choice, &source.peer, &data[0])?;
        // Network IDs share the JS-safe interval with playback. Route only the
        // active random capability and reject a collision with the current player.
        let id = ((1u64 << 52) | (getrandom::u64().map_err(|_| BUSY)? & ((1 << 52) - 1))) as i64;
        let state = SESSION.lock().map_err(|_| BUSY)?;
        if state.player.as_ref().is_some_and(|p| p.id == id) {
            return Err(BUSY);
        }
        drop(state);
        let retired = CURRENT.lock().map_err(|_| BUSY)?.replace(Arc::new(Frame {
            id,
            born: Instant::now(),
            source,
            mime,
            reader: Mutex::new((worker, Cache::default())),
            _pin: pin,
        }));
        drop(retired);
        Ok(id)
    })
    .await
    .map_err(|_| STALE)??;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(TTL).await;
        release(id);
    });
    Ok(id)
}

fn range(req: &Request<Vec<u8>>, size: u64) -> Option<(u64, u64, u64)> {
    let mut ranges = req.headers().get_all("range").iter();
    let value = ranges
        .next()
        .map_or(Some("bytes=0-"), |v| v.to_str().ok())?;
    if ranges.next().is_some() {
        return None;
    }
    let (start, end) = crate::media::video::segment(value, size)?;
    let offset = start / PART * PART;
    Some((offset, start, end.min(offset + PART - 1)))
}

pub(super) fn serve(
    app: &tauri::AppHandle,
    id: i64,
    origin: &str,
    req: &Request<Vec<u8>>,
) -> Option<Response<Vec<u8>>> {
    let frame = current(id)?;
    let source = &frame.source;
    source.check(app).ok()?;
    let size = source.choice.size;
    let reply = Response::builder()
        .header("Access-Control-Allow-Origin", origin)
        .header(
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges",
        )
        .header("Content-Type", frame.mime)
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    if req.method() == Method::HEAD {
        return reply.header("Content-Length", size).body(vec![]).ok();
    }
    let Some((offset, start, end)) = range(req, size) else {
        return reply
            .status(416)
            .header("Content-Range", format!("bytes */{size}"))
            .body(vec![])
            .ok();
    };
    // Single flight across all ranges, but no global session lock during I/O.
    let mut reader = frame.reader.lock().ok()?;
    let (worker, cache) = &mut *reader;
    let live = || owns(id);
    if !live() {
        return None;
    }
    let block = cache.block(offset, size, || source.part(app, worker, id, offset).ok())?;
    let body = block
        .get((start - offset) as usize..=(end - offset) as usize)?
        .to_vec();
    source.check(app).ok()?;
    if !live() {
        return None;
    }
    reply
        .status(206)
        .header("Content-Length", body.len())
        .header("Content-Range", format!("bytes {start}-{end}/{size}"))
        .body(body)
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_fetch_an_entire_video() {
        assert!(!eligible(0));
        assert!(!eligible(1024 * 1024));
        assert!(eligible(1024 * 1024 + 1));
        assert!(!eligible((8u64 << 30) + 1));
    }

    #[test]
    fn head_tail_and_invalid_ranges() {
        let size = PART * 10 + 7;
        let parse = |value| {
            range(
                &Request::builder()
                    .header("Range", value)
                    .body(vec![])
                    .unwrap(),
                size,
            )
        };
        assert_eq!(parse("bytes=0-"), Some((0, 0, PART - 1)));
        assert_eq!(parse("bytes=-7"), Some((PART * 10, PART * 10, size - 1)));
        assert_eq!(parse("bytes=131071-131074"), Some((0, PART - 1, PART - 1)));
        for raw in ["bytes=-0", "bytes=0-2,4-6", "bytes=99999999-", "bytes=2-1"] {
            assert!(parse(raw).is_none());
        }
        let req = Request::builder()
            .header("Range", "bytes=0-")
            .header("Range", "bytes=-1")
            .body(vec![])
            .unwrap();
        assert!(range(&req, size).is_none());
    }

    #[test]
    fn failures_spend_budget_but_cached_repeats_do_not() {
        let mut cache = Cache::default();
        let offset = 10 * PART;
        let size = offset + 1;
        let hit = || Some(json!({"data":"AQ==","fetchedBytes":1}));
        assert_eq!(cache.block(offset, size, hit), Some(&[1u8][..]));
        for _ in 1..LIMIT {
            assert!(cache.block(0, size, || None).is_none());
        }
        assert!(cache.block(PART, size, || panic!()).is_none());
        assert_eq!(cache.block(offset, size, || panic!()), Some(&[1u8][..]));
        assert_eq!(cache.attempts, 8);
    }

    #[test]
    fn accept_forwarding_flags_but_reject_expiry_and_stale_selection() {
        let c = Choice {
            message_id: 1,
            media_id: "document:7".into(),
            size: 10 * PART,
            photo: None,
            identity: None,
        };
        let msg = json!({"chat":{"id":"-1","protected":true},"protected":true,"expiring":false,"id":1,
            "media":{"kind":"video","mime":"video/mp4","id":"document:7","size":c.size}});
        assert_eq!(validate(&c, "-1", &msg), Ok("video/mp4"));
        for (key, value) in [
            ("/expiring", json!(true)),
            ("/protected", Value::Null),
            ("/chat/protected", Value::Null),
            ("/media/size", json!(c.size + 1)),
            ("/media/id", json!("document:8")),
            ("/id", json!(2)),
        ] {
            let mut changed = msg.clone();
            *changed.pointer_mut(key).unwrap() = value;
            assert!(validate(&c, "-1", &changed).is_err());
        }
    }
}
