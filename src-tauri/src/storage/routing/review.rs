//! The panel submits identities only. Never accept a path, a digest, a media
//! descriptor, or a proposed replacement receipt from the webview.
use super::*;
use crate::media::video::LocalPlayback;
use rusqlite::TransactionBehavior;
use serde::Deserialize;
use tauri::Manager;

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Compare,
    Download,
    Ignored,
    Manual,
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    candidate_id: i64,
    task_id: i64,
    revision: String,
    action: Action,
}

type Reply = std::result::Result<Value, &'static str>;
const STALE: &str = "待确认项、授权或目录已改变，请刷新";
const FILE: &str = "已有文件已变化或不可读，请重新核验";
fn revision(c: &Candidate, e: &Value) -> String {
    fingerprint(json!([c.identity, c.scope, e["binding"], e["nonce"]]))
}
fn check(c: &Candidate, owner: i64, root: &str) -> Result<()> {
    if c.account != owner
        || Path::new(root).canonicalize().ok().as_deref() != Some(Path::new(&c.root))
    {
        return Err(Error::WrongAccount);
    }
    Ok(())
}
fn list(db: &mut Connection, owner: i64, root: &str) -> Result<Value> {
    let tx = db.transaction()?;
    let mut items = vec![];
    let mut q=tx.prepare("SELECT candidate_id FROM subscription_routes r JOIN routing_authorized a ON a.cid=r.candidate_id WHERE r.account=? AND r.action='review' ORDER BY candidate_id")?;
    for id in q.query_map([owner], |r| r.get(0))? {
        let c = Candidate::get(&tx, id?)?;
        check(&c, owner, root)?;
        let (_, _, Some(task_id), e) = c.previous(&tx)?.ok_or(Error::StalePage)? else {
            return Err(Error::StalePage);
        };
        let available = local(&tx, &c, task_id)?.is_some_and(|v| v.binding() == e["binding"]);
        items.push(
            json!({"candidateId":c.id,"taskId":task_id,"revision":revision(&c,&e),"incoming":c.info,
            "existing":available.then_some(&e["local"]),"reasons":e["reasons"]}),
        );
    }
    Ok(json!({"items":items}))
}
struct Pending {
    candidate: Candidate,
    binding: Value,
}
fn pending(
    db: &Connection,
    owner: i64,
    root: &str,
    r: &Request,
) -> Result<std::result::Result<Pending, Value>> {
    let c = Candidate::get(db, r.candidate_id)?;
    check(&c, owner, root)?;
    let (state, _, id, e) = c.previous(db)?.ok_or(Error::StalePage)?;
    if id != Some(r.task_id) || r.revision != revision(&c, &e) {
        return Err(Error::StalePage);
    }
    if state != "review" {
        return Ok(Err(
            json!({"state":state,"conflict":"该项已在其他窗口处理"}),
        ));
    }
    Ok(Ok(Pending {
        candidate: c,
        binding: e["binding"].clone(),
    }))
}
fn target(db: &Connection, p: &Pending, id: i64) -> Result<Option<Local>> {
    Ok(local(db, &p.candidate, id)?.filter(|v| v.binding() == p.binding))
}
fn commit(db: &mut Connection, owner: i64, root: &str, r: Request) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let p = match pending(&tx, owner, root, &r)? {
        Ok(p) => p,
        Err(conflict) => return Ok(conflict),
    };
    let mut guard = None;
    let next = match r.action {
        Action::Manual => {
            guard = target(&tx, &p, r.task_id)?.and_then(|v| v.verify(&p.candidate));
            if guard.is_none() {
                return Ok(json!({"state":"review","conflict":FILE}));
            }
            "manual"
        }
        Action::Ignored => "ignored",
        Action::Download => "download",
        Action::Compare => return Err(Error::StalePage),
    };
    if tx.execute("UPDATE subscription_routes SET action=?1,evidence=json_set(evidence,'$.decision',?1,'$.decided',unixepoch())
        WHERE candidate_id=?2 AND task_id=?3 AND account=?4 AND action='review' AND relation='similar'",params![next,r.candidate_id,r.task_id,owner])?!=1 {return Err(Error::StalePage)}
    tx.commit()?;
    drop(guard);
    Ok(json!({"state":next}))
}

pub(super) fn run(
    store: &Store,
    owner: i64,
    root: String,
    request: Option<Request>,
    leases: &LocalPlayback,
) -> Reply {
    let Some(r) = request else {
        return store
            .call(move |db| list(db, owner, &root))
            .map_err(|_| STALE);
    };
    if r.action == Action::Ignored || r.action == Action::Manual {
        return store
            .call(move |db| commit(db, owner, &root, r))
            .map_err(|_| STALE);
    }
    let snapshot = {
        let root = root.clone();
        let r = r.clone();
        store
            .call(move |db| {
                let tx = db.transaction()?;
                let p = match pending(&tx, owner, &root, &r)? {
                    Ok(p) => p,
                    Err(conflict) => return Ok(Err(conflict)),
                };
                let file = if r.action == Action::Compare {
                    target(&tx, &p, r.task_id)?.and_then(|v| v.playback())
                } else {
                    None
                };
                Ok(Ok((p.candidate, file)))
            })
            .map_err(|_| STALE)?
    };
    let (c, file) = match snapshot {
        Ok(v) => v,
        Err(conflict) => return Ok(conflict),
    };
    if r.action == Action::Download {
        // Advisory preflight only. The queue still owns reservation and dispatch.
        let size = c.info["bytes"].as_i64().ok_or(STALE)?;
        let quota = store.quota(owner, None).map_err(|_| STALE)?;
        if quota["open"] != true
            || quota["daily"].as_i64().ok_or(STALE)? - quota["today"].as_i64().ok_or(STALE)? < size
            || quota["monthly"].as_i64().ok_or(STALE)? - quota["month"].as_i64().ok_or(STALE)?
                < size
        {
            return Err("不在下载时段或额度不足，尚未放行");
        }
        if !crate::storage::volume::status(store, Path::new(&root), size as u64)
            .map_err(|_| "无法检查磁盘空间")?
            .allowed
        {
            return Err("磁盘空间不足，尚未放行");
        }
        return store
            .call(move |db| commit(db, owner, &root, r))
            .map_err(|_| STALE);
    }
    let (peer, key) = file.ok_or(FILE)?;
    let ticket = store.catalog_ticket(owner, peer).map_err(|_| FILE)?;
    let lease = store
        .catalog_playback(ticket, key)
        .map_err(|_| FILE)?
        .ok_or(FILE)?;
    if !store
        .call(move |db| {
            let tx = db.transaction()?;
            let Ok(p) = pending(&tx, owner, &root, &r)? else {
                return Ok(false);
            };
            Ok(target(&tx, &p, r.task_id)?.is_some())
        })
        .map_err(|_| STALE)?
    {
        return Err(STALE);
    }
    let local = leases.insert(lease)?;
    Ok(
        json!({"state":"review","local":local,"remote":{"line":0,"peer":c.peer.to_string(),"message_id":c.message,"media_id":c.source}}),
    )
}

#[tauri::command]
pub async fn subscription_review(
    app: tauri::AppHandle,
    account: String,
    root: String,
    request: Option<Request>,
) -> Reply {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, owner, current) = crate::links::download::context(&app)?;
        if account != owner.to_string() || current != root {
            return Err(STALE);
        }
        run(&db, owner, root, request, &app.state::<LocalPlayback>())
    })
    .await
    .map_err(|_| "待确认操作异常")?
}
