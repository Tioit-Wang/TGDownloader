//! Per-volume reading position, independent of the current media version and scan cursor.
use super::*;
use serde_json::{Value, json};

pub(crate) const SCHEMA:&str="CREATE TABLE catalog_reading(
 account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<0), root TEXT NOT NULL,
 message INTEGER NOT NULL, item INTEGER NOT NULL, published INTEGER NOT NULL, offset_px REAL NOT NULL,
 seen INTEGER NOT NULL, PRIMARY KEY(account,peer,root)
) STRICT;";

#[derive(Deserialize)]
struct Position {
    message: i32,
    item: i32,
    published: i64,
    offset: f64,
    seen: i32,
}

fn resolve(db: &Connection, account: i64, root: &str, peer: &str, request: Value) -> Result<Value> {
    let (epoch, generation) = search::fence(db, account, root)?;
    let fence = json!({"epoch":epoch,"generation":generation});
    let group = search::peer_id(Some(peer))?.ok_or(Error::StalePage)?;
    if !db
        .prepare("SELECT 1 FROM tracked_groups WHERE account=? AND peer=?")?
        .exists(params![account, group])?
    {
        return Err(Error::StalePage);
    }
    let mut locate = None;
    let latest = request["op"].as_str() == Some("latest");
    let date = match request["op"].as_str() {
        Some("save") => {
            if request["fence"] != fence {
                return Err(Error::StalePage);
            }
            let p: Position = serde_json::from_value(request).map_err(|_| Error::StalePage)?;
            if p.offset.abs()>1_000_000. || p.seen<0 || !db.prepare("SELECT 1 FROM catalog_items i JOIN catalog_groups g ON i.scope=g.id WHERE g.account=? AND g.peer=? AND i.message=? AND i.item=? AND i.published=?")?.exists(params![account,group,p.message,p.item,p.published])? {return Err(Error::StalePage)}
            db.execute("INSERT INTO catalog_reading VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,peer,root) DO UPDATE SET message=excluded.message,item=excluded.item,published=excluded.published,offset_px=excluded.offset_px,seen=max(seen,excluded.seen)",params![account,group,root,p.message,p.item,p.published,p.offset,p.seen])?;
            return Ok(json!({"saved":true}));
        }
        Some("restore") | Some("latest") => None,
        Some("locate") => {
            let key: Key =
                serde_json::from_value(request["key"].clone()).map_err(|_| Error::StalePage)?;
            if key.message <= 0 || key.item < 0 {
                return Err(Error::StalePage);
            }
            locate = Some(key);
            None
        }
        Some("date") => Some(
            request["from"]
                .as_i64()
                .zip(request["to"].as_i64())
                .filter(|&(a, b)| 0 <= a && a <= b && b <= 9_007_199_254_740_991)
                .ok_or(Error::StalePage)?,
        ),
        _ => return Err(Error::StalePage),
    };
    let saved=db.query_row("SELECT message,item,published,offset_px,seen FROM catalog_reading WHERE account=? AND peer=? AND root=?",params![account,group,root],|r|Ok(Position{message:r.get(0)?,item:r.get(1)?,published:r.get(2)?,offset:r.get(3)?,seen:r.get(4)?})).optional()?;
    let seen = saved.as_ref().map_or(0, |s| s.seen);
    let saved = if latest { None } else { saved };
    let offset = saved
        .as_ref()
        .filter(|_| date.is_none() && locate.is_none())
        .map_or(0., |s| s.offset);
    let mut query = request
        .get("query")
        .cloned()
        .unwrap_or(json!({"category":"all"}));
    // A targeted jump starts a real 120-item feed page with context on both sides.
    let lead = if locate.is_some() {
        60
    } else {
        query["limit"].as_u64().unwrap_or(80).clamp(1, 13) as i64 - 1
    };
    if !query["after"].is_null() {
        return Err(Error::StalePage);
    }
    let mut query: search::Query =
        serde_json::from_value(query.take()).map_err(|_| Error::StalePage)?;
    query.peer = Some(peer.to_owned());
    let mut filter = search::filter(account, &mut query, epoch, generation)?;
    filter.category(&query);
    let search::Filter {
        predicate,
        args,
        rank,
    } = filter;
    let (from, to) = date.unwrap_or_else(|| {
        let ts = saved.as_ref().map_or(0, |p| p.published);
        (ts, ts)
    });
    // A hidden hit does not cover a date gap. Only a visible exact match
    // (below) or a bracket inside ONE scanned interval avoids the probe.
    let needs_fetch=date.is_some() && !db.prepare("SELECT 1 FROM catalog_groups g WHERE account=?1 AND peer=?2 AND (
        EXISTS(SELECT 1 FROM catalog_ranges x WHERE x.scope=g.id
          AND (x.lo=1 OR EXISTS(SELECT 1 FROM catalog_items WHERE scope=g.id AND message BETWEEN x.lo AND x.hi AND published<?3))
          AND EXISTS(SELECT 1 FROM catalog_items WHERE scope=g.id AND message BETWEEN x.lo AND x.hi AND published>?4)))")?.exists(params![account,group,from,to])?;
    let exact = match (latest, date, locate, saved.as_ref()) {
        (true, _, _, _) => "published=(SELECT max(published) FROM visible)".to_owned(),
        (false, _, Some(k), _) => format!("message={} AND item={}", k.message, k.item),
        (false, Some(_), _, _) => format!("published BETWEEN {from} AND {to}"),
        (false, _, _, Some(p)) => format!("message={} AND item={}", p.message, p.item),
        _ => "0".to_owned(),
    };
    // Window and seek use search's exact tie-break; project keys rather than whole metadata pages.
    let sql=format!("{}, visible AS (SELECT id,message,item,published,{rank} score FROM classified c JOIN catalog_roots r ON r.account=?1 {predicate}),
        ranked AS (SELECT *,row_number() OVER w - 1 idx,lag(score,{}) OVER w prev_rank,lag(id,{}) OVER w prev_id,
        count(*) OVER () matched,sum(message>{seen} AND {seen}>0) OVER () fresh FROM visible WINDOW w AS (ORDER BY score DESC,id DESC))
        SELECT message,item,published,idx,prev_rank,prev_id,matched,fresh,({exact}) hit FROM ranked
        ORDER BY hit DESC, max(0,{from}-published,published-{to}),idx LIMIT 1",search::ITEMS,lead+1,lead+1);
    let mut result = json!({"fence":fence,"target":null,"offset":offset,"seen":seen,"newCount":0,"index":null,"after":null,"feedAfter":null,"exact":false,"needsFetch":needs_fetch,"matched":0});
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(&args))?;
    if let Some(row) = rows.next()? {
        result["matched"] = json!(row.get::<_, i64>(6)?);
        result["newCount"] = json!(row.get::<_, i64>(7)?);
        if row.get::<_, bool>(8)? {
            result["needsFetch"] = json!(false);
        }
        if locate.is_some() && !row.get::<_, bool>(8)? {
            // A deleted or filtered attachment is not permission to point at a neighbour.
            return Ok(result);
        }
        if saved.is_some() || date.is_some() || locate.is_some() {
            let message: i32 = row.get(0)?;
            let item: i32 = row.get(1)?;
            let published: i64 = row.get(2)?;
            result["target"] = json!({"message":message,"item":item,"published":published});
            result["index"] = json!(row.get::<_, i64>(3)?);
            result["exact"] = json!(row.get::<_, bool>(8)?);
            if let Some(id) = row.get::<_, Option<i64>>(5)? {
                result["after"] = json!({"epoch":epoch,"generation":generation,"id":id,"rank":row.get::<_,i64>(4)?});
            }
            result["feedAfter"]=db.query_row("SELECT published,message,item FROM catalog_items i JOIN catalog_groups g ON g.id=i.scope WHERE account=? AND peer=? AND (published,message,item)>(?,?,?) AND (remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id)) ORDER BY published,message,item LIMIT 1 OFFSET ?",params![account,group,published,message,item,lead],|r|Ok(json!(Anchor{published:r.get(0)?,key:Key{message:r.get(1)?,item:r.get(2)?}}))).optional()?.unwrap_or(Value::Null);
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn catalog_anchor(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    request: Value,
) -> std::result::Result<Value, &'static str> {
    let root = request["root"].as_str().ok_or("目录不可用")?.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        search::local(app, account, root, move |db, user, path| {
            resolve(db, user, path, &peer, request)
        })
    })
    .await
    .map_err(|_| "定位本地索引异常")?
}

#[cfg(test)]
mod tests;
