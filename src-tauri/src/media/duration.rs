use super::*;
use std::io::{BufReader, Read, Seek, SeekFrom};

fn integer(r: &mut impl Read, n: usize) -> Option<u64> {
    let mut data = [0; 8];
    r.read_exact(data.get_mut(8usize.checked_sub(n)?..)?).ok()?;
    Some(u64::from_be_bytes(data))
}
// Seek past mdat, including extended-size boxes. Only descend into moov.
fn mp4(r: &mut (impl Read + Seek), mut end: u64) -> Option<f64> {
    let mut inside = false;
    for _ in 0..2048 {
        let start = r.stream_position().ok()?;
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
        if inside && tag == 0x6d766864 {
            let mut hdr = r.take(next - body);
            let width = match integer(&mut hdr, 1)? {
                0 => 4,
                1 => 8,
                _ => return None,
            };
            integer(&mut hdr, 3)?;
            integer(&mut hdr, width)?;
            integer(&mut hdr, width)?;
            let scale = integer(&mut hdr, 4)?;
            let ticks = integer(&mut hdr, width)?;
            if scale == 0 || ticks == u64::MAX || (width == 4 && ticks == u32::MAX as u64) {
                return None;
            }
            return Some(ticks as f64 * 1000. / scale as f64);
        }
        if next == end {
            return None;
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
fn index(store: &Store, db: &Connection, user: i64, root: &str) -> Result<Value> {
    let mut cursor = 0i64;
    let mut added = 0usize;
    let mut unknown = 0usize;
    loop {
        let batch=(||->rusqlite::Result<Vec<_>>{
 let mut q=db.prepare("SELECT t.rowid,t.bytes,r.path,r.digest FROM tasks t JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1) WHERE t.account=? AND t.root=? AND t.state='completed' AND t.rowid>? AND t.duration_ms IS NULL AND t.bytes=r.bytes AND (lower(substr(r.path,-4)) IN ('.mp4','.mkv') OR lower(substr(r.path,-5))='.webm') ORDER BY t.rowid LIMIT 64")?;
 q.query_map(params![user,root,cursor],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect()
 })().map_err(|_|"读取视频索引失败")?;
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
                updates.push((id, path, digest, ms))
            } else {
                unknown += 1
            }
        }
        if updates.is_empty() {
            continue;
        }
        let dir = root.to_owned();
        added+=store.call(move|c|{
 let tx=c.transaction()?;
 let mut count=0;
 for (id,path,digest,ms) in updates {
 count+=tx.execute("UPDATE tasks AS t SET duration_ms=? WHERE rowid=? AND account=? AND root=? AND state='completed' AND duration_ms IS NULL AND EXISTS(SELECT 1 FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND bytes=t.bytes AND path=? AND digest=? AND (t.receipt_path IS NULL OR path=t.receipt_path))",params![ms,id,user,dir,path,digest])?;
 }
 tx.commit()?;Ok(count)
 }).map_err(|_|"保存视频时长失败")?;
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
