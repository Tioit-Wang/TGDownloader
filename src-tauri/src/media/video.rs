use super::*;
use std::io::{Read, Seek, SeekFrom};
use tauri::http::{Method, Request, Response};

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
    let mut file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() != size {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = vec![0; (end - start + 1) as usize];
    file.read_exact(&mut bytes).ok()?;
    reply.header("Content-Length", bytes.len()).body(bytes).ok()
}
pub fn serve(app: &tauri::AppHandle, main: bool, req: Request<Vec<u8>>) -> Reply {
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
    if id >= 1 << 52 {
        return crate::links::browse::stream(app, id, origin, &req).unwrap_or_else(|| reject(404));
    }
    let Ok((db, user, root)) = context(app) else {
        return reject(404);
    };
    stream(&db, user, root, id, origin, &req).unwrap_or_else(|| reject(404))
}
#[cfg(test)]
mod tests;
