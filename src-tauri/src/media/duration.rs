use super::*;
use std::io::{BufReader, Read, Seek, SeekFrom};

fn integer(r: &mut impl Read, n: usize) -> Option<u64> {
    let mut data = [0; 8];
    r.read_exact(data.get_mut(8usize.checked_sub(n)?..)?).ok()?;
    Some(u64::from_be_bytes(data))
}
// Skip media data; only descend into moov and its movie extends box (mvex).
fn mp4(r: &mut (impl Read + Seek), mut end: u64) -> Option<f64> {
    let mut inside = false;
    let mut movie_end = None;
    let mut timescale = None;
    let mut fragment_ticks = None;
    for _ in 0..2048 {
        let start = r.stream_position().ok()?;
        if start == end {
            end = movie_end.take()?;
        }
        if end.checked_sub(start)? < 8 {
            return None;
        }
        let size = integer(r, 4)?;
        let tag = integer(r, 4)?;
        let next = match size {
            0 => end,
            1 => start.checked_add(integer(r, 8)?)?,
            _ => start.checked_add(size)?,
        };
        let body = r.stream_position().ok()?;
        if next > end || next < body {
            return None;
        }
        if !inside && tag == 0x6d6f6f76 {
            inside = true;
            end = next;
            continue;
        }
        if inside && movie_end.is_none() && tag == 0x6d766578 {
            // mvex
            movie_end = Some(end);
            end = next;
            continue;
        }
        let mvhd = inside && movie_end.is_none() && tag == 0x6d766864;
        let mehd = movie_end.is_some() && tag == 0x6d656864;
        if mvhd || mehd {
            let mut hdr = r.take(next - body);
            let width = match integer(&mut hdr, 1)? {
                0 => 4,
                1 => 8,
                _ => return None,
            };
            integer(&mut hdr, 3)?;
            if mvhd {
                integer(&mut hdr, width)?;
                integer(&mut hdr, width)?;
                let scale = integer(&mut hdr, 4)?;
                if scale == 0 {
                    return None;
                }
                timescale = Some(scale);
            }
            let ticks = integer(&mut hdr, width)?;
            let valid =
                ticks != 0 && ticks != u64::MAX && !(width == 4 && ticks == u32::MAX as u64);
            if valid && mehd {
                fragment_ticks = Some(ticks);
            }
            // Fragmented MP4 often sets mvhd.duration to zero. mehd uses the
            // same timescale and may precede mvhd in the movie box.
            if let Some(scale) = timescale {
                if let Some(duration) = (mvhd && valid).then_some(ticks).or(fragment_ticks) {
                    return Some(duration as f64 * 1000. / scale as f64);
                }
            }
        }
        r.seek(SeekFrom::Start(next)).ok()?;
    }
    None
}
fn vint(r: &mut impl Read, id: bool) -> Option<u64> {
    let first = integer(r, 1)? as u8;
    let n = first.leading_zeros() as usize;
    if n >= 8 || (id && n >= 4) {
        return None;
    }
    let head = if id { first } else { first & (0x7f >> n) };
    let v = ((head as u64) << (8 * n)) | integer(r, n)?;
    Some(if !id && v == (1u64 << (7 * (n + 1))) - 1 {
        u64::MAX
    } else {
        v
    })
}
fn matroska(r: &mut (impl Read + Seek), mut end: u64) -> Option<f64> {
    let mut level = 0;
    let mut scale = 1_000_000;
    let mut duration = None;
    for _ in 0..2048 {
        if r.stream_position().ok()? == end {
            return duration.map(|d: f64| d * scale as f64 / 1_000_000.);
        }
        let id = vint(r, true)?;
        let size = vint(r, false)?;
        let start = r.stream_position().ok()?;
        let next = if size == u64::MAX && id == 0x18538067 {
            end
        } else {
            start.checked_add(size)?
        };
        if start > end || next > end {
            return None;
        }
        match (level, id) {
            (0, 0x18538067) | (1, 0x1549a966) => {
                level += 1;
                end = next;
                continue;
            }
            (2, 0x2ad7b1) => scale = integer(r, size.try_into().ok()?)?,
            (2, 0x4489) => {
                duration = Some(match size {
                    4 => f32::from_bits(integer(r, 4)? as u32) as f64,
                    8 => f64::from_bits(integer(r, 8)?),
                    _ => return None,
                })
            }
            _ => {}
        }
        r.seek(SeekFrom::Start(next)).ok()?;
    }
    None
}
fn probe(path: &Path) -> Option<i64> {
    let file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut r = BufReader::new(file);
    let ms = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" => mp4(&mut r, len)?,
        "mkv" | "webm" => matroska(&mut r, len)?,
        _ => return None,
    }
    .round();
    (1.0..=9_007_199_254_740_991.)
        .contains(&ms)
        .then_some(ms as i64)
}
// Ordinary reads only probe videos on the requested page. A duration filter
// must also consider videos not yet indexed, before SQL excludes them.
pub(super) fn library_page(
    store: &Store,
    db: &Connection,
    user: i64,
    root: &str,
    f: &Value,
) -> Result<Value> {
    let result = page(db, user, root, f)?; // validates workspace scope and filters first
    if f.get("coverId").is_some() {
        return Ok(result);
    }
    let filtered = ["minMs", "maxMs"]
        .iter()
        .any(|&key| f[key].as_i64().unwrap_or(0) > 0);
    let ids = if filtered {
        if f["before"] != 0 {
            return Ok(result);
        }
        None
    } else {
        let ids: Vec<_> = result["rows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| {
                r["durationMs"].as_i64().unwrap_or(0) <= 0
                    && matches!(r["format"].as_str(), Some("mp4" | "webm" | "mkv"))
            })
            .filter_map(|r| r["id"].as_i64())
            .collect();
        if ids.is_empty() {
            return Ok(result);
        }
        Some(json!(ids).to_string())
    };
    let changes = index_rows(store, db, user, root, ids.as_deref())?;
    if changes["added"] == 0 {
        Ok(result)
    } else {
        page(db, user, root, f)
    }
}

fn index(store: &Store, db: &Connection, user: i64, root: &str) -> Result<Value> {
    index_rows(store, db, user, root, None)
}

fn index_rows(
    store: &Store,
    db: &Connection,
    user: i64,
    root: &str,
    ids: Option<&str>,
) -> Result<Value> {
    let mut cursor = 0i64;
    let mut added = 0usize;
    let mut unknown = 0usize;
    loop {
        let batch = (|| -> rusqlite::Result<Vec<_>> {
            // Keep the bounded lookup indexable by rowid, even on a large library.
            let subset = if ids.is_some() { "AND t.rowid IN (SELECT value FROM json_each(?4))" } else { "" };
            let mut q = db.prepare(&format!("SELECT t.rowid,t.bytes,r.path,r.digest FROM tasks t
                JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts WHERE account=t.account
                    AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media
                    AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1)
                WHERE t.account=?1 AND t.root=?2 AND t.state='completed' AND t.rowid>?3 {subset}
                AND coalesce(t.duration_ms,0)<=0 AND t.bytes=r.bytes
                AND (lower(substr(r.path,-4)) IN ('.mp4','.mkv') OR lower(substr(r.path,-5))='.webm')
                ORDER BY t.rowid LIMIT 64"))?;
            let args = params![user, root, cursor, ids];
            q.query_map(&args[..q.parameter_count()], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect()
        })().map_err(|_| "读取视频索引失败")?;
        if batch.is_empty() {
            break;
        }
        let mut updates = Vec::new();
        for (id, size, path, digest) in batch {
            cursor = id;
            if let Some(ms) = checked(root, &path, size as u64)
                .ok()
                .and_then(|p| probe(&p))
            {
                updates.push((id, size, path, digest, ms))
            } else {
                unknown += 1
            }
        }
        if updates.is_empty() {
            continue;
        }
        let dir = root.to_owned();
        added += store.call(move |c| {
            let tx = c.transaction()?;
            let mut count = 0;
            for (id, size, path, digest, ms) in updates {
                count += tx.execute("UPDATE tasks AS t SET duration_ms=? WHERE rowid=? AND account=?
                    AND root=? AND state='completed' AND coalesce(duration_ms,0)<=0 AND bytes=?
                    AND (SELECT path=? AND digest=? AND bytes=t.bytes FROM receipts WHERE account=t.account
                        AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media
                        AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1)",
                    params![ms,id,user,dir,size,path,digest])?;
            }
            tx.commit()?;
            Ok(count)
        }).map_err(|_| "保存视频时长失败")?;
    }
    Ok(json!({"added":added,"unknown":unknown}))
}
#[tauri::command]
pub async fn index_duration(app: tauri::AppHandle) -> Result<Value> {
    static GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = GATE.try_acquire().map_err(|_| "正在读取视频时长")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (store, user, root) = context(&app)?;
        let db = reader(&crate::workspace::data_dir(&app)?.join("tasks.db"))?;
        index(&store, &db, user, &root)
    })
    .await
    .map_err(|_| "时长线程异常")?
}
#[cfg(test)]
mod tests;
