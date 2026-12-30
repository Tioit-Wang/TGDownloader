//! One immutable publication and an append-only series of whitelisted results.
use super::*;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    account: String,
    generation: i64,
    peer: Option<String>,
    from: Option<i64>,
    until: Option<i64>,
    result: String,
    snapshot: Option<i64>,
    before: Option<i64>,
    detail: Option<i64>,
}

// Count and page the exact same projection. The high-water event id is also
// carried across page and detail requests, even when retries arrive meanwhile.
const SCOPE: &str = "WITH scoped AS (
 SELECT a.*,e.result,e.reason FROM discovery_activity a JOIN discovery_events e
 ON e.id=(SELECT max(id) FROM discovery_events WHERE activity=a.id AND id<=?1)
 WHERE a.account=?2 AND (?3 IS NULL OR a.peer=?3)
 AND (?4 IS NULL OR a.first_seen>=?4) AND (?5 IS NULL OR a.first_seen<?5)
 AND (a.first_seen>0 OR (?4 IS NULL AND ?5 IS NULL))) ";
const PAGE: usize = 25;

fn query(db: &Connection, account: i64, q: Query) -> Result<Value> {
    if generation(db, account)? != q.generation || q.account != account.to_string() {
        return Err(Error::WrongAccount);
    }
    let peer = q
        .peer
        .map(|s| {
            s.parse::<i64>()
                .ok()
                .filter(|p| *p < 0 && p.to_string() == s)
                .ok_or(Error::StalePage)
        })
        .transpose()?;
    let latest: i64 = db.query_row("SELECT coalesce(max(e.id),0) FROM discovery_events e JOIN discovery_activity a ON a.id=e.activity WHERE a.account=?",[account],|r|r.get(0))?;
    let snapshot = q.snapshot.unwrap_or(latest);
    if !(0..=latest).contains(&snapshot)
        || q.from.zip(q.until).is_some_and(|(a, b)| a >= b)
        || q.before.is_some_and(|v| v <= 0 || q.snapshot.is_none())
        || !matches!(
            q.result.as_str(),
            "discovered"
                | "matched"
                | "completed"
                | "waiting"
                | "duplicate"
                | "review"
                | "failed"
                | "filtered"
                | "withdrawn"
        )
    {
        return Err(Error::StalePage);
    }
    if let Some(id) = q.detail {
        let mut stmt=db.prepare("SELECT e.id,e.at,e.result,e.reason,e.attempt,e.revision FROM discovery_events e JOIN discovery_activity a ON a.id=e.activity WHERE a.account=? AND a.id=? AND e.id<=? AND (?4 IS NULL OR e.id<?4) ORDER BY e.id DESC LIMIT 26")?;
        let entries=stmt.query_map(params![account,id,snapshot,q.before], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"at":r.get::<_,i64>(1)?,"result":r.get::<_,String>(2)?,"reason":r.get::<_,String>(3)?,"attempt":r.get::<_,Option<i64>>(4)?,"revision":r.get::<_,Option<i64>>(5)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(page(entries, snapshot));
    }
    let totals = db.query_row(
        &format!(
            "{SCOPE} SELECT count(*),count(*) FILTER(WHERE matched),
      count(*) FILTER(WHERE result='completed'),count(*) FILTER(WHERE result='waiting'),
      count(*) FILTER(WHERE result='duplicate'),count(*) FILTER(WHERE result='review'),
      count(*) FILTER(WHERE result='failed'),count(*) FILTER(WHERE result='filtered'),
      count(*) FILTER(WHERE result='withdrawn') FROM scoped"
        ),
        params![snapshot, account, peer, q.from, q.until],
        |r| {
            Ok(json!({
        "discovered":r.get::<_,i64>(0)?,"matched":r.get::<_,i64>(1)?,"completed":r.get::<_,i64>(2)?,
        "waiting":r.get::<_,i64>(3)?,"duplicate":r.get::<_,i64>(4)?,"review":r.get::<_,i64>(5)?,
        "failed":r.get::<_,i64>(6)?,"filtered":r.get::<_,i64>(7)?,"withdrawn":r.get::<_,i64>(8)?}))
        },
    )?;
    let mut stmt=db.prepare(&format!("{SCOPE} SELECT id,peer,message,item,version,grant_revision,published,first_seen,rule_revision,matched,result,reason FROM scoped
        WHERE (?6='discovered' OR (?6='matched' AND matched) OR result=?6) AND (?7 IS NULL OR id<?7) ORDER BY id DESC LIMIT 26"))?;
    let entries=stmt.query_map(params![snapshot,account,peer,q.from,q.until,q.result,q.before],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"peer":r.get::<_,i64>(1)?.to_string(),"message":r.get::<_,i32>(2)?,"item":r.get::<_,i32>(3)?,"version":r.get::<_,String>(4)?,
        "grantRevision":r.get::<_,i64>(5)?,"published":r.get::<_,i64>(6)?,"firstSeen":r.get::<_,i64>(7)?,"ruleRevision":r.get::<_,i64>(8)?,
        "matched":r.get::<_,bool>(9)?,"result":r.get::<_,String>(10)?,"reason":r.get::<_,String>(11)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut response = page(entries, snapshot);
    response["totals"] = totals;
    Ok(response)
}
fn page(mut entries: Vec<Value>, snapshot: i64) -> Value {
    let next = if entries.len() > PAGE {
        entries.truncate(PAGE);
        entries[PAGE - 1]["id"].as_i64()
    } else {
        None
    };
    json!({"entries":entries,"next":next,"snapshot":snapshot})
}
impl Store {
    pub(crate) fn discovery_activity(&self, account: i64, request: Query) -> Result<Value> {
        self.call(move |db| {
            let tx = db.transaction()?;
            query(&tx, account, request)
        })
    }
}
#[tauri::command]
pub async fn discovery_activity(
    app: tauri::AppHandle,
    request: Query,
) -> std::result::Result<Value, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, account, _) = crate::links::download::context(&app)?;
        db.discovery_activity(account, request)
            .map_err(|_| "订阅活动已变化，请刷新后重试")
    })
    .await
    .map_err(|_| "活动查询异常")?
}
