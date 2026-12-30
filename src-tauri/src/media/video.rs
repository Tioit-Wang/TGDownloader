use super::*;
use std::io::{Read, Seek, SeekFrom};
use tauri::http::{Method, Request, Response};

#[cfg(all(debug_assertions, feature = "unified-e2e"))]
mod unified_fixture;

type Reply = Response<Vec<u8>>;
const LIMIT: u64 = 2 * 1024 * 1024;
#[cfg(windows)]
const ORIGIN: &str = "http://tauri.localhost";
#[cfg(unix)]
const ORIGIN: &str = "tauri://localhost";
fn reject(status: u16) -> Reply {
    Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .body(vec![])
        .unwrap()
}
fn access(req: &Request<Vec<u8>>, main: bool) -> Option<(i64, &str)> {
    let origin = req.headers().get("origin")?.to_str().ok()?;
    if !main
        || !(origin == ORIGIN || cfg!(debug_assertions) && origin == "http://localhost:1420")
        || req.uri().query().is_some()
    {
        return None;
    }
    let raw = req.uri().path().strip_prefix('/')?;
    let id = raw.parse::<i64>().ok()?;
    (id > 0 && id.to_string() == raw).then_some((id, origin))
}
pub(crate) fn segment(value: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = value.strip_prefix("bytes=")?.split_once('-')?;
    let num = |s: &str| {
        if s.bytes().all(|c| c.is_ascii_digit()) {
            s.parse::<u64>().ok()
        } else {
            None
        }
    };
    let last = size.checked_sub(1)?;
    let start = if a.is_empty() {
        size.saturating_sub(num(b)?)
    } else {
        num(a)?
    };
    let end = if a.is_empty() || b.is_empty() {
        last
    } else {
        num(b)?.min(last)
    };
    (start <= end).then(|| (start, end.min(start.saturating_add(LIMIT - 1))))
}
fn stream(
    db: &Store,
    user: i64,
    root: String,
    id: i64,
    origin: &str,
    req: &Request<Vec<u8>>,
) -> Option<Reply> {
    let dir = root.clone();
    let (path,size)=db.call(move|c|Ok(c.query_row("SELECT r.path,r.bytes FROM tasks t JOIN receipts r ON r.account=t.account AND r.peer=CAST(t.peer AS TEXT) AND r.message=t.message AND r.media=t.media AND t.bytes=r.bytes AND (t.receipt_path IS NULL OR r.path=t.receipt_path) WHERE t.account=? AND t.root=? AND t.rowid=? AND t.state='completed' ORDER BY r.finished DESC,r.rowid DESC LIMIT 1",params![user,dir,id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?)))?)).ok()?;
    let size = u64::try_from(size).ok()?;
    let path = checked(&root, &path, size).ok()?;
    let mut file = std::fs::File::open(&path).ok()?;
    read_range(&mut file, &path, size, origin, req)
}

// Keep IDs below the network stream range and out of the task namespace.
const LOCAL_BASE: i64 = 1 << 51;
const COPY_BASE: i64 = 3 << 50;
const COPY_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);
pub(crate) type CopyOpener = std::sync::Arc<
    dyn Fn(&Store, i64, &str) -> Option<(std::fs::File, PathBuf, u64)> + Send + Sync,
>;
struct CopyHandle {
    used: std::time::Instant,
    open: CopyOpener,
}
#[derive(Default)]
pub struct LocalPlayback {
    next: std::sync::atomic::AtomicI64,
    copies: Mutex<std::collections::HashMap<i64, CopyHandle>>,
    leases: Mutex<VecDeque<(i64, crate::storage::catalog::receipts::Playback)>>,
}
impl LocalPlayback {
    fn allocate(&self, base: i64) -> Result<i64> {
        use std::sync::atomic::Ordering::Relaxed;
        self.next
            .try_update(Relaxed, Relaxed, |n| (n < 1 << 50).then_some(n + 1))
            .map(|n| base + n)
            .map_err(|_| "本地播放句柄耗尽")
    }
    pub(crate) fn copy_id(&self, opener: Option<CopyOpener>) -> Result<i64> {
        let id = self.allocate(COPY_BASE)?;
        if let Some(open) = opener {
            let mut copies = self.copies.lock().map_err(|_| "本地播放不可用")?;
            if copies.len() >= 4096 {
                copies.retain(|_, v| v.used.elapsed() < COPY_TTL);
            }
            if copies.len() >= 4096 {
                return Err("副本播放句柄已满，请稍后重试");
            }
            copies.insert(
                id,
                CopyHandle {
                    used: std::time::Instant::now(),
                    open,
                },
            );
        }
        Ok(id)
    }
    fn copy_opener(&self, id: i64) -> Option<CopyOpener> {
        let mut copies = self.copies.lock().ok()?;
        let handle = copies
            .get_mut(&id)
            .filter(|v| v.used.elapsed() < COPY_TTL)?;
        handle.used = std::time::Instant::now();
        Some(handle.open.clone())
    }
    pub(super) fn copy_folder(
        &self,
        db: &Store,
        user: i64,
        root: &str,
        id: i64,
        show: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<()> {
        let stale = "副本已失效，请重新查重";
        let open = self.copy_opener(id).ok_or(stale)?;
        let (_file, path, _) = open(db, user, root).ok_or(stale)?;
        show(path.parent().ok_or(stale)?)
    }
    pub(crate) fn insert(&self, lease: crate::storage::catalog::receipts::Playback) -> Result<i64> {
        let mut leases = self.leases.lock().map_err(|_| "本地播放不可用")?;
        let id = self.allocate(LOCAL_BASE)?;
        if leases.len() >= 16 {
            leases.pop_front();
        }
        leases.push_back((id, lease));
        Ok(id)
    }
    pub(crate) fn release(&self, id: i64) {
        if id >= COPY_BASE {
            if let Ok(mut copies) = self.copies.lock() {
                copies.remove(&id);
            }
            return;
        }
        if let Ok(mut leases) = self.leases.lock() {
            leases.retain(|(key, _)| *key != id);
        }
    }
    pub(crate) fn read(
        &self,
        db: &Store,
        user: i64,
        root: &str,
        id: i64,
        origin: &str,
        req: &Request<Vec<u8>>,
    ) -> Option<Reply> {
        if id >= COPY_BASE {
            let open = self.copy_opener(id)?;
            let (mut file, path, size) = open(db, user, root)?;
            let reply = read_range(&mut file, &path, size, origin, req)?;
            open(db, user, root)?;
            return Some(reply);
        }
        let mut leases = self.leases.lock().ok()?;
        let (_, lease) = leases.iter_mut().find(|(key, _)| *key == id)?;
        let (path, size) = lease.validate(db, user, root)?;
        let path = path.to_owned();
        read_range(&mut lease.file, &path, size, origin, req)
    }
}
#[tauri::command]
pub fn catalog_release(state: tauri::State<'_, LocalPlayback>, id: i64) {
    state.release(id);
}

fn read_range(
    file: &mut std::fs::File,
    path: &Path,
    size: u64,
    origin: &str,
    req: &Request<Vec<u8>>,
) -> Option<Reply> {
    let mime = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        _ => return None,
    };
    let mut reply = Response::builder()
        .header("Access-Control-Allow-Origin", origin)
        .header(
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges",
        )
        .header("Accept-Ranges", "bytes")
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store");
    if req.method() == Method::HEAD {
        return reply.header("Content-Length", size).body(vec![]).ok();
    }
    let mut ranges = req.headers().get_all("range").iter();
    let (start, end) = if let Some(range) = ranges.next() {
        let Some((a, b)) = range
            .to_str()
            .ok()
            .and_then(|s| segment(s, size))
            .filter(|_| ranges.next().is_none())
        else {
            return reply
                .status(416)
                .header("Content-Range", format!("bytes */{size}"))
                .body(vec![])
                .ok();
        };
        reply = reply
            .status(206)
            .header("Content-Range", format!("bytes {a}-{b}/{size}"));
        (a, b)
    } else if size <= LIMIT {
        (0, size.checked_sub(1)?)
    } else {
        return reply.status(400).body(vec![]).ok();
    };
    if file.metadata().ok()?.len() != size {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = vec![0; (end - start + 1) as usize];
    file.read_exact(&mut bytes).ok()?;
    reply.header("Content-Length", bytes.len()).body(bytes).ok()
}
pub fn serve(app: &tauri::AppHandle, main: bool, req: Request<Vec<u8>>) -> Reply {
    let started = std::time::Instant::now();
    crate::diagnostics::mark(
        "request",
        main as u64,
        req.headers().contains_key("range") as u64,
    );
    let reply = respond(app, main, req);
    crate::diagnostics::mark(
        "response",
        reply.status().as_u16() as u64,
        started.elapsed().as_millis() as u64,
    );
    reply
}
fn respond(app: &tauri::AppHandle, main: bool, req: Request<Vec<u8>>) -> Reply {
    let Some((id, origin)) = access(&req, main) else {
        return reject(403);
    };
    if req.method() == Method::OPTIONS {
        return Response::builder()
            .status(204)
            .header("Access-Control-Allow-Origin", origin)
            .header("Access-Control-Allow-Methods", "GET, HEAD")
            .header("Access-Control-Allow-Headers", "Range")
            .body(vec![])
            .unwrap();
    }
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return reject(405);
    }
    #[cfg(all(debug_assertions, feature = "unified-e2e"))]
    if let Some(reply) = unified_fixture::respond(id, origin, &req) {
        return reply;
    }
    if id >= 1 << 52 {
        return crate::links::browse::stream(app, id, origin, &req).unwrap_or_else(|| reject(404));
    }
    let Ok((db, user, root)) = context(app) else {
        return reject(404);
    };
    if id >= LOCAL_BASE {
        use tauri::Manager;
        return app
            .try_state::<LocalPlayback>()
            .and_then(|leases| leases.read(&db, user, &root, id, origin, &req))
            .unwrap_or_else(|| reject(404));
    }
    stream(&db, user, root, id, origin, &req).unwrap_or_else(|| reject(404))
}
#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "video/tests/copies.rs"]
mod copies;

#[cfg(test)]
#[path = "video/tests/a2_local.rs"]
mod a2_local;
