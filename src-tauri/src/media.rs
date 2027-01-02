pub mod cleanup;
pub mod duplicates;
pub mod save_copy;
use crate::{links::download::context, storage::Store};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Mutex,
};
type Result<T> = std::result::Result<T, &'static str>;
const FORMATS: [&str; 6] = ["jpg", "png", "webp", "mp4", "webm", "mkv"];
fn reader(path: &Path) -> Result<Connection> {
    #[cfg(unix)]
    let path = crate::storage::unix::database(path, false).map_err(|_| "媒体索引路径不安全")?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY;
    #[cfg(unix)]
    let flags = flags | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    let db = Connection::open_with_flags(path, flags).map_err(|_| "无法打开媒体索引")?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
        .map_err(|_| "只读连接异常")?;
    Ok(db)
}
// Only fixed suffixes and sort expressions enter SQL. Classification never grants open access.
fn category_clause(category: &str) -> Result<String> {
    const TYPES: [(&str, &str); 4] = [
        (
            "image",
            "jpg jpeg png webp bmp avif heic heif tif tiff jfif",
        ),
        ("video", "mp4 mkv webm mov avi m4v flv wmv mpg mpeg ts 3gp"),
        ("audio", "mp3 ogg oga opus flac wav m4a aac wma amr"),
        ("gif", "gif"),
    ];
    if category == "all" {
        return Ok(String::new());
    }
    let terms = TYPES
        .iter()
        .filter(|(k, _)| category == "file" || *k == category)
        .flat_map(|(_, list)| list.split_whitespace())
        .map(|ext| format!("t.relative LIKE '%.{ext}'"))
        .collect::<Vec<_>>();
    if terms.is_empty() {
        return Err("媒体分类无效");
    }
    let not = if category == "file" { "NOT " } else { "" };
    Ok(format!(" AND {not}({})", terms.join(" OR ")))
}
// Resolve only a visible video. Never persist a path or use a task id as file identity.
fn video_cover_key(
    user: i64,
    root: &str,
    id: i64,
    path: &str,
    size: u64,
    digest: &str,
) -> Result<String> {
    let file = checked(root, path, size)?;
    if !matches!(
        file.extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("mp4" | "webm" | "mkv")
    ) {
        return Err("仅支持视频封面");
    }
    let meta = std::fs::File::open(&file)
        .and_then(|f| f.metadata())
        .map_err(|_| "视频不可读")?;
    let modified = meta.modified().map_err(|_| "无法验证视频修改时间")?;
    if meta.len() != size || !meta.is_file() || id <= 0 || id >= 1 << 52 {
        return Err("视频文件已改变");
    }
    let identity = format!(
        "{user}\0{root}\0{id}\0{path}\0{size}\0{digest}\0{modified:?}\0{:?}",
        meta.created().ok()
    );
    Ok(Sha256::digest(identity.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn page(db: &Connection, user: i64, root: &str, f: &Value) -> Result<Value> {
    let num = |key: &str| f[key].as_i64().filter(|n| *n >= 0).ok_or("筛选数值无效");
    let (before, from, to, min, max) = (
        num("before")?,
        num("from")?,
        num("to")?,
        num("min")?,
        num("max")?,
    );
    let query = f["query"].as_str().ok_or("搜索条件无效")?.trim();
    let peer = f["peer"].as_str().ok_or("来源无效")?.trim();
    let format = f["format"].as_str().ok_or("格式无效")?;
    let favorites = f["favorites"].as_bool().ok_or("收藏条件无效")?;
    if let Some(scope) = f.get("workspaceScope") {
        let expected =
            serde_json::to_string(&(user.to_string(), root)).map_err(|_| "媒体作用域无效")?;
        if scope.as_str() != Some(expected.as_str()) {
            return Err("媒体账号或目录已切换");
        }
    }
    let cover_id = if f.get("coverId").is_some() {
        Some(num("coverId")?)
    } else {
        None
    };
    // A supplied snapshot (even []) supersedes legacy per-task flags. SQLite
    // materializes the tuple list once, before ORDER BY / cursor pagination.
    let keys = match f.get("favoriteKeys") {
        None => None,
        Some(Value::Array(keys))
            if keys.iter().all(|k| {
                k.as_array().is_some_and(|a| a.len() == 3)
                    && k[0].as_str().is_some_and(|v| v.parse::<i64>().is_ok())
                    && k[1].as_i64().is_some_and(|v| v > 0)
                    && k[2]
                        .as_str()
                        .is_some_and(|v| !v.is_empty() && v.len() <= 640)
            }) =>
        {
            Some(serde_json::to_string(keys).map_err(|_| "收藏列表无效")?)
        }
        _ => return Err("收藏列表无效"),
    };
    if query.len() > 512
        || (!format.is_empty() && !FORMATS.contains(&format))
        || (max != 0 && min > max)
        || (to != 0 && from > to)
    {
        return Err("筛选范围无效");
    }
    let peer = if peer.is_empty() {
        None
    } else {
        Some(peer.parse::<i64>().map_err(|_| "请输入数字来源编号")?)
    };
    let upper = |n: i64| if n == 0 { i64::MAX } else { n };
    let bound = |k: &str| if f.get(k).is_none() { Ok(0) } else { num(k) };
    let (short, long) = (bound("minMs")?, bound("maxMs")?);
    if long > 0 && short > long {
        return Err("时长范围无效");
    }
    let option = |key: &str, fallback: &'static str| match f.get(key) {
        None => Ok(fallback),
        Some(v) => v.as_str().ok_or("媒体查询选项无效"),
    };
    let category = category_clause(option("category", "all")?)?;
    let sort = option("sort", "default")?;
    let (field, direction, cmp) = match sort {
        "default" => ("t.rowid", "DESC", "<"),
        "newest" => ("r.finished", "DESC", "<"),
        "oldest" => ("r.finished", "ASC", ">"),
        "largest" => ("t.bytes", "DESC", "<"),
        "smallest" => ("t.bytes", "ASC", ">"),
        _ => return Err("媒体排序无效"),
    };
    let (seek, order, cursor) = if sort == "default" {
        ("t.rowid < ?3".to_owned(), "t.rowid DESC".to_owned(), 0)
    } else {
        let value = if before == 0 { 0 } else { num("cursorValue")? };
        (
            format!("(?3=0 OR ({field},t.rowid) {cmp} (?15,?3))"),
            format!("{field} {direction}, t.rowid {direction}"),
            value,
        )
    };
    let starred = if keys.is_some() {
        "(t.peer,t.message,t.media) IN (SELECT CAST(value->>0 AS INTEGER),value->>1,value->>2 FROM json_each(?16))"
    } else {
        "t.favorite"
    };
    let by_id = if cover_id.is_some() {
        "AND t.rowid=?17 AND t.bytes=r.bytes"
    } else {
        ""
    };
    let sql = format!("SELECT t.rowid,t.peer,t.message,t.relative,t.bytes,r.finished,{starred},t.duration_ms,t.media,r.path,r.digest FROM tasks t INDEXED BY library
 JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1)
 WHERE (?12 OR (t.duration_ms>0 AND t.duration_ms BETWEEN ?13 AND ?14))
 AND t.account=?1 AND t.root=?2 AND t.state='completed' {by_id} AND {seek} AND r.finished BETWEEN ?4 AND ?5 AND t.bytes BETWEEN ?6 AND ?7 AND (?8 IS NULL OR t.peer=?8) AND (?9=0 OR ({starred})) AND (?10='' OR lower(substr(t.relative,-length(?10)-1))='.'||?10)
 AND (?11='' OR instr(lower(t.relative),lower(?11))>0 OR instr(CAST(t.message AS TEXT),?11)>0
      OR EXISTS (SELECT 1 FROM catalog_matched m JOIN catalog_display d ON d.resource=m.resource AND d.version=m.version
                  WHERE m.local_id=t.rowid AND m.account=t.account AND m.task_root=t.root AND m.path=r.path AND m.digest=r.digest
                    AND instr(lower(json_extract(d.metadata,'$.name')),lower(?11))>0))
 {category} ORDER BY {order} LIMIT 61");
    let mut stmt = db.prepare(&sql).map_err(|_| "媒体索引异常")?;
    let anchor = if sort == "default" {
        upper(before)
    } else {
        before
    };
    let args = params![
        user,
        root,
        anchor,
        from,
        upper(to),
        min,
        upper(max),
        peer,
        favorites,
        format,
        query,
        short == 0 && long == 0,
        short,
        upper(long),
        cursor,
        keys,
        cover_id
    ];
    let rows = stmt.query_map(&args[..stmt.parameter_count()], |r| {
        let relative = r.get::<_, String>(3)?;
        let name = relative.rsplit(['/', '\\']).next().unwrap_or_default();
        let id = r.get::<_, i64>(0)?;
        let bytes = r.get::<_, i64>(4)?;
        let mut row = json!({"id":id,"peer":r.get::<_,i64>(1)?.to_string(),"message":r.get::<_,i64>(2)?,
            "name":name,"format":name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase(),"bytes":bytes,
            "finished":r.get::<_,i64>(5)?,"favorite":r.get::<_,bool>(6)?,"durationMs":r.get::<_,Option<i64>>(7)?,
            "media_id":r.get::<_,String>(8)?});
        if cover_id.is_some() && bytes > 0 {
            let path = r.get::<_, String>(9)?;
            let digest = r.get::<_, String>(10)?;
            if let Ok(key) = video_cover_key(user, root, id, &path, bytes as u64, &digest) {
                row["coverKey"] = json!(key);
            }
        }
        Ok(row)
    }).map_err(|_| "媒体查询失败")?;
    let mut rows = rows
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "媒体记录无效")?;
    let more = rows.len() > 60;
    rows.truncate(60);
    Ok(json!({"rows":rows,"more":more}))
}
#[tauri::command]
pub async fn media_page(app: tauri::AppHandle, filter: Value) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (store, user, root) = context(&app)?;
        duration::library_page(
            &store,
            &reader(&crate::workspace::data_dir(&app)?.join("tasks.db"))?,
            user,
            &root,
            &filter,
        )
    })
    .await
    .map_err(|_| "媒体查询线程异常")?
}
fn groups(db: &Connection, user: i64, root: &str) -> Result<Value> {
    let mut stmt = db
        .prepare(
            "SELECT t.peer,COUNT(*) FROM tasks t INDEXED BY library
             JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path) ORDER BY finished DESC,rowid DESC LIMIT 1)
             WHERE t.account=?1 AND t.root=?2 AND t.state='completed'
             GROUP BY t.peer ORDER BY COUNT(*) DESC,t.peer ASC",
        )
        .map_err(|_| "媒体索引异常")?;
    let rows = stmt
        .query_map(params![user, root], |r| {
            Ok(json!({
                "peer": r.get::<_, i64>(0)?.to_string(),
                "count": r.get::<_, i64>(1)?
            }))
        })
        .map_err(|_| "媒体查询失败")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "媒体记录无效")?;
    Ok(Value::Array(rows))
}
#[tauri::command]
pub async fn media_groups(app: tauri::AppHandle) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_db, user, root) = context(&app)?;
        groups(
            &reader(&crate::workspace::data_dir(&app)?.join("tasks.db"))?,
            user,
            &root,
        )
    })
    .await
    .map_err(|_| "媒体查询线程异常")?
}
fn favorite(db: &Store, user: i64, root: String, id: i64, value: bool) -> Result<()> {
    let n=db.call(move|c|Ok(c.execute("UPDATE tasks SET favorite=? WHERE account=? AND root=? AND rowid=? AND state='completed'",params![value,user,root,id])?)).map_err(|_|"更新收藏失败")?;
    if n == 1 {
        Ok(())
    } else {
        Err("媒体不存在")
    }
}
pub(crate) fn checked(root: &str, path: &str, size: u64) -> Result<PathBuf> {
    #[cfg(unix)]
    if !Path::new(root).is_absolute() {
        return Err("媒体目录必须是绝对路径");
    }
    let base = Path::new(root).canonicalize().map_err(|_| "目录不可用")?;
    let p = Path::new(path);
    if !p.starts_with(&base)
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("文件不在媒体目录内");
    }
    let actual = p.canonicalize().map_err(|_| "文件缺失，请检查索引")?;
    let ext = actual
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if actual != p
        || !FORMATS.contains(&ext.as_str())
        || !actual
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() == size)
    {
        return Err("文件路径、格式或大小已改变");
    }
    Ok(actual)
}
static CACHE: Mutex<VecDeque<(String, String)>> = Mutex::new(VecDeque::new());
pub(crate) fn thumb(path: &Path, digest: &str) -> Result<String> {
    render_thumb(path, digest, false)
}
pub(crate) static DECODE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
pub(crate) fn render_thumb(path: &Path, digest: &str, desktop: bool) -> Result<String> {
    let cache_key = format!("{desktop}:{digest}");
    if !matches!(
        path.extension()
            .and_then(|v| v.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("jpg" | "png" | "webp")
    ) {
        return Err("仅支持图片缩略图");
    }
    let mut cache = CACHE.lock().map_err(|_| "缩略图缓存不可用")?;
    if let Some(index) = cache.iter().position(|(key, _)| key == &cache_key) {
        let entry = cache.remove(index).unwrap();
        let data = entry.1.clone();
        cache.push_back(entry);
        return Ok(data);
    }
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(32 * 1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|_| "图片读取失败")?;
    if bytes.len() > 32 * 1024 * 1024
        || Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            != digest
    {
        return Err("图片过大或校验失败");
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "格式未知")?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(128 * 1024 * 1024);
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| "解码失败")?;
    let (w, h) = if desktop { (1280, 1280) } else { (240, 180) };
    let rgb = image
        .thumbnail(w.min(image.width()), h.min(image.height()))
        .to_rgb8();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, if desktop { 88 } else { 75 })
        .encode_image(&rgb)
        .map_err(|_| "缩略图生成失败")?;
    let data = format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg));
    if cache.len() >= 128 {
        cache.pop_front();
    }
    cache.push_back((cache_key, data.clone()));
    Ok(data)
}
pub(crate) fn open_media(file: &Path, folder: bool) -> Result<()> {
    let target = if folder {
        file.parent().ok_or("无法定位目录")?
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = file.metadata().map_err(|_| "无法验证文件权限")?;
            if meta.permissions().mode() & 0o111 != 0 {
                return Err("拒绝打开带执行权限的媒体文件");
            }
        }
        file
    };
    crate::workspace::open_external(target.as_os_str()).map_err(|_| "系统无法打开此文件")
}
#[tauri::command]
pub async fn media_action(app: tauri::AppHandle, id: i64, action: String) -> Result<String> {
    if !(1..(1_i64 << 51)).contains(&id) {
        return Err("无效的媒体记录");
    }
    let _permit = if action == "thumb" {
        Some(DECODE.acquire().await.map_err(|_| "缩略图服务关闭")?)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move||{
 let (db,user,root)=context(&app)?;
 if matches!(action.as_str(),"favorite"|"unfavorite"){favorite(&db,user,root,id,action=="favorite")?;return Ok(String::new())}
 let dir=root.clone();
 let (path,size,digest)=db.call(move|c|Ok(c.query_row("SELECT r.path,r.bytes,r.digest FROM tasks t JOIN receipts r ON r.account=t.account AND r.peer=CAST(t.peer AS TEXT) AND r.message=t.message AND r.media=t.media AND (t.receipt_path IS NULL OR r.path=t.receipt_path) WHERE t.account=? AND t.root=? AND t.rowid=? AND t.state='completed' ORDER BY r.finished DESC,r.rowid DESC LIMIT 1",params![user,dir,id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?)).map_err(|_|"媒体回执不存在")?;
 let file=checked(&root,&path,size.try_into().map_err(|_|"文件大小异常")?)?;
 match action.as_str(){"thumb"=>return render_thumb(&file,&digest,true),"folder"=>open_media(&file,true)?,"open"=>open_media(&file,false)?,_=>return Err("操作无效")};
 Ok(String::new())
 }).await.map_err(|_|"媒体操作线程异常")?
}
pub mod duration;
pub mod repair;
pub mod stats;
#[cfg(test)]
mod tests;
pub mod video;
