use super::*;
use axum::{body::Body, extract::Query, http::HeaderMap};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::params;
use std::{collections::HashMap, path::PathBuf, sync::Mutex as Lock};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

// Only use titles already loaded by the desktop; never request dialogs from Web.
static TITLES: Lock<Option<(i64, HashMap<String, String>)>> = Lock::new(None);

pub(crate) fn remember_groups(user: i64, rows: &[Value]) {
    let names = rows
        .iter()
        .filter_map(|r| {
            let name = r["title"].as_str()?.trim();
            let peer = r["id"].as_str()?;
            (!name.is_empty()).then(|| (peer.to_owned(), name.to_owned()))
        })
        .collect();
    if let Ok(mut cache) = TITLES.lock() {
        *cache = Some((user, names));
    }
}
pub(super) async fn speed(State(site): State<Shared>) -> Json<Value> {
    let rate = site.db.speed.current(site.user, &site.root);
    Json(json!({"bytesPerSecond":rate}))
}

// Resolve the same receipt for counts, pagination and playback, including reused files.
const SOURCE: &str = " FROM tasks t JOIN receipts r ON r.rowid=(
    SELECT rowid FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT)
    AND message=t.message AND media=t.media AND bytes=t.bytes
    AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1)
    WHERE t.account=?1 AND t.root=?2 AND t.state='completed' ";

pub(super) async fn groups(State(site): State<Shared>) -> Result<Json<Value>, Code> {
    let user = site.user;
    let store = site.db.clone();
    let rows = tokio::task::spawn_blocking(move || {
        store.call(move |db| {
            let mut stmt = db.prepare(&format!(
                "SELECT t.peer,count(*) {SOURCE} GROUP BY t.peer ORDER BY max(t.rowid) DESC"
            ))?;
            let rows = stmt.query_map(params![user, site.root], |r| {
                Ok((r.get::<_, i64>(0)?.to_string(), r.get::<_, i64>(1)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    })
    .await
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
    .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let cache = TITLES.lock().map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    let names = cache.as_ref().filter(|(owner, _)| *owner == user);
    Ok(Json(Value::Array(
        rows.into_iter()
            .map(|(peer, count)| {
                let name = names
                    .and_then(|(_, map)| map.get(&peer))
                    .cloned()
                    .unwrap_or_else(|| format!("群组 {peer}"));
                json!({"peer":peer,"name":name,"count":count})
            })
            .collect(),
    )))
}

pub(super) async fn media(
    State(site): State<Shared>,
    Query(q): Query<HashMap<String, i64>>,
) -> Result<Json<Value>, Code> {
    let before = q.get("before").copied().unwrap_or(0);
    let peer = q.get("peer").copied();
    if before < 0 || peer == Some(0) {
        return Err(Code::BAD_REQUEST);
    }
    let db = site.db.clone();
    tokio::task::spawn_blocking(move||db.call(move|db|{
        let mut stmt=db.prepare(&format!("SELECT t.rowid,t.peer,t.relative,t.bytes {SOURCE} AND t.rowid<?3 AND (?4 IS NULL OR t.peer=?4) ORDER BY t.rowid DESC LIMIT 60"))?;
        let rows=stmt.query_map(params![site.user,site.root,if before==0{i64::MAX}else{before},peer],|r|{
            let relative:String=r.get(2)?;
            let name=relative.rsplit(['/', '\\']).next().unwrap_or_default();
            let format=name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
            Ok(json!({"id":r.get::<_,i64>(0)?,"peer":r.get::<_,i64>(1)?.to_string(),"name":name,"format":format,"bytes":r.get::<_,i64>(3)?}))
        })?;
        Ok(Json(Value::Array(rows.collect::<rusqlite::Result<Vec<_>>>()?)))
    })).await.map_err(|_|Code::INTERNAL_SERVER_ERROR)?.map_err(|_|Code::SERVICE_UNAVAILABLE)
}

struct Media {
    path: PathBuf,
    size: u64,
    digest: String,
    mime: &'static str,
}
async fn resolve(site: Shared, id: i64) -> Result<Media, Code> {
    tokio::task::spawn_blocking(move || {
        let user = site.user;
        let root = site.root.clone();
        let (path, size, digest) = site
            .db
            .call(move |db| {
                Ok(db.query_row(
                    &format!("SELECT r.path,r.bytes,r.digest {SOURCE} AND t.rowid=?3"),
                    params![user, root, id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )?)
            })
            .map_err(|_| Code::NOT_FOUND)?;
        let size = u64::try_from(size).map_err(|_| Code::NOT_FOUND)?;
        let path = crate::media::checked(&site.root, &path, size).map_err(|_| Code::NOT_FOUND)?;
        let mime = match path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "jpg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "mp4" => "video/mp4",
            "webm" => "video/webm",
            "mkv" => "video/x-matroska",
            _ => return Err(Code::NOT_FOUND),
        };
        Ok(Media {
            path,
            size,
            digest,
            mime,
        })
    })
    .await
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
}

pub(super) async fn thumbnail(
    State(site): State<Shared>,
    Path(id): Path<i64>,
) -> Result<Response, Code> {
    let item = resolve(site, id).await?;
    tokio::task::spawn_blocking(move || {
        let data = crate::media::thumb(&item.path, &item.digest).map_err(|_| Code::NOT_FOUND)?;
        let jpeg = STANDARD
            .decode(
                data.strip_prefix("data:image/jpeg;base64,")
                    .ok_or(Code::NOT_FOUND)?,
            )
            .map_err(|_| Code::NOT_FOUND)?;
        Ok(([(header::CONTENT_TYPE, "image/jpeg")], jpeg).into_response())
    })
    .await
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
}

pub(super) async fn play(
    State(site): State<Shared>,
    Path(id): Path<i64>,
) -> Result<Response, Code> {
    if !resolve(site.clone(), id).await?.mime.starts_with("video/") {
        return Err(Code::NOT_FOUND);
    }
    let key = secret()?;
    let secure = if site.origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "tg_play={key}; Path=/api/file/{id}; HttpOnly; SameSite=Strict; Max-Age=1800{secure}"
    );
    site.auth.lock().await.playback = Some((id, key));
    Ok((Code::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response())
}

pub(super) async fn file(
    State(site): State<Shared>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> Result<Response, Code> {
    let Media {
        path, size, mime, ..
    } = resolve(site, id).await?;
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes");
    let mut ranges = headers.get_all(header::RANGE).iter();
    let (start, len) = if let Some(range) = ranges.next() {
        let Some((a, b)) = range
            .to_str()
            .ok()
            .and_then(|s| crate::media::video::segment(s, size))
            .filter(|_| ranges.next().is_none())
        else {
            return Ok((
                Code::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response());
        };
        response = response
            .status(Code::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {a}-{b}/{size}"));
        (a, b - a + 1)
    } else {
        (0, size)
    };
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|_| Code::NOT_FOUND)?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|_| Code::NOT_FOUND)?;
    response
        .header(header::CONTENT_LENGTH, len)
        .body(Body::from_stream(ReaderStream::new(file.take(len))))
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)
}
