//! Tracking is local intent. It never imports legacy subscriptions or creates download jobs.
use super::{Error, Result, Store, TransactionBehavior, params};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
pub mod grant;
pub mod manage;
pub mod restore;
pub mod visit;

pub(super) const SCHEMA: &str = "
CREATE TABLE login_generation(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL) STRICT;
INSERT INTO login_generation VALUES(1,1);
CREATE TRIGGER track_logout AFTER INSERT ON signed_out BEGIN UPDATE login_generation SET generation=generation+1; END;
CREATE TRIGGER track_login AFTER DELETE ON signed_out BEGIN UPDATE login_generation SET generation=generation+1; END;
CREATE TRIGGER track_register AFTER INSERT ON accounts BEGIN UPDATE login_generation SET generation=generation+1; END;
CREATE TRIGGER track_rebind AFTER UPDATE OF binding ON accounts BEGIN UPDATE login_generation SET generation=generation+1; END;
CREATE TABLE tracked_groups(
 account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<0),
 dialog TEXT NOT NULL CHECK(json_valid(dialog)), tracked_at INTEGER NOT NULL DEFAULT(unixepoch()),
 removed_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
 sort_key INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 permission TEXT NOT NULL DEFAULT 'allowed' CHECK(permission IN ('allowed','unknown','restricted','lost')),
 PRIMARY KEY(account,peer)
) STRICT;
CREATE INDEX tracking_order ON tracked_groups(account,removed_at,pinned DESC,sort_key,peer);
CREATE TABLE tracking_grants(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(account,peer),
 FOREIGN KEY(account,peer) REFERENCES tracked_groups(account,peer)
) STRICT;
CREATE TABLE tracking_prepare(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, revision INTEGER NOT NULL,
 PRIMARY KEY(account,peer), FOREIGN KEY(account,peer) REFERENCES tracked_groups(account,peer)
) STRICT;";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    pub peer: String,
    pub dialog: Value,
    pub removed: bool,
    pub pinned: bool,
    pub revision: i64,
    pub permission: String,
    pub access_status: Option<String>,
    pub tracked_at: i64,
    pub subscribed: bool,
    pub ever_subscribed: bool,
    pub grant_revision: i64,
    pub root_epoch: i64,
    pub pending: bool,
    pub visited: i64,
    pub latest: i64,
    pub unread: i64,
    pub resources: i64,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub generation: i64,
    pub groups: Vec<Relation>,
}

// Compare the login epoch inside the same transaction as the mutation. Even switching
// away and back to the same numeric id invalidates a previously opened dialog.
fn generation(db: &Connection, account: i64) -> Result<i64> {
    let (epoch, valid): (i64, bool) = db.query_row(
        "SELECT generation, (SELECT count(*) FROM active_accounts)=1 AND EXISTS(SELECT 1 FROM active_accounts WHERE id=?) FROM login_generation",
        [account], |r| Ok((r.get(0)?,r.get(1)?)))?;
    valid.then_some(epoch).ok_or(Error::WrongAccount)
}

impl Store {
    pub fn tracking(&self, account: i64) -> Result<Snapshot> {
        self.call(move |db| {
            let tx = db.transaction()?;
            let view = snapshot(&tx, account)?;
            tx.commit()?;
            Ok(view)
        })
    }
}

// Return the exact post-mutation view. If constructing it fails, the caller
// can still roll back instead of reporting a failed but committed grant.
fn snapshot(tx: &Connection, account: i64) -> Result<Snapshot> {
    let generation = generation(tx, account)?;
    let mut q = tx.prepare("SELECT t.peer,t.dialog,t.removed_at IS NOT NULL,t.pinned,t.revision,t.permission,t.tracked_at,
                t.removed_at IS NULL AND coalesce(g.enabled,0),
                EXISTS(SELECT 1 FROM tracking_prepare p WHERE p.account=t.account AND p.peer=t.peer AND p.revision=t.revision),
                t.visited,
                coalesce((SELECT max(published) FROM catalog_items WHERE scope=c.id AND remote<>'deleted'),0),
                (SELECT count(*) FROM catalog_items WHERE scope=c.id AND published>t.tracked_at AND message>t.read_through AND remote<>'deleted' AND t.removed_at IS NULL),
                (SELECT count(*) FROM catalog_items i WHERE scope=c.id AND (remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id)))
                ,coalesce(g.revision,0),coalesce((SELECT epoch FROM catalog_roots WHERE account=t.account),0)
                ,EXISTS(SELECT 1 FROM tracking_grant_scope s WHERE s.account=t.account AND s.peer=t.peer)
                ,CASE WHEN EXISTS(SELECT 1 FROM platform_wait WHERE account=t.account AND until_time>unixepoch()) THEN 'cooling'
                 WHEN EXISTS(SELECT 1 FROM access_checks a WHERE a.account=t.account AND a.peer=t.peer AND a.revision=t.revision AND a.generation=(SELECT generation FROM login_generation) AND a.retry>unixepoch()) THEN 'unavailable' END
                FROM tracked_groups t LEFT JOIN tracking_grants g USING(account,peer)
                LEFT JOIN catalog_groups c ON c.account=t.account AND c.peer=t.peer
                WHERE t.account=? ORDER BY t.removed_at IS NOT NULL,t.pinned DESC,t.sort_key,t.peer")?;
    let groups = q
        .query_map([account], |r| {
            let text: String = r.get(1)?;
            let dialog = serde_json::from_str(&text).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            Ok(Relation {
                peer: r.get::<_, i64>(0)?.to_string(),
                dialog,
                removed: r.get(2)?,
                pinned: r.get(3)?,
                revision: r.get(4)?,
                permission: r.get(5)?,
                tracked_at: r.get(6)?,
                subscribed: r.get(7)?,
                pending: r.get(8)?,
                visited: r.get(9)?,
                latest: r.get(10)?,
                unread: r.get(11)?,
                resources: r.get(12)?,
                grant_revision: r.get(13)?,
                root_epoch: r.get(14)?,
                ever_subscribed: r.get(15)?,
                access_status: r.get(16)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(q);
    Ok(Snapshot { generation, groups })
}

fn account_id(account: &str) -> std::result::Result<i64, &'static str> {
    account
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == account)
        .ok_or("账号无效")
}

#[tauri::command]
pub async fn tracking_list(
    app: tauri::AppHandle,
    account: String,
) -> std::result::Result<Snapshot, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = Store::open(&crate::workspace::data_dir(&app)?.join("tasks.db"))
            .map_err(|_| "跟踪数据库不可用")?;
        db.tracking(account_id(&account)?)
            .map_err(|_| "无法读取跟踪，请核对当前账号")
    })
    .await
    .map_err(|_| "读取跟踪异常")?
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Added,
    Existing,
    Restore,
    Unavailable,
}

#[derive(Debug, Serialize)]
pub struct Outcome {
    pub peer: String,
    pub status: Status,
}

// Never accept a dialog, permission flag or login identity supplied by a UI row.
fn checked_dialog(
    peer: &str,
    dialog: Option<&Value>,
) -> std::result::Result<(i64, String), Status> {
    let id = peer
        .parse::<i64>()
        .ok()
        .filter(|id| *id < 0 && id.to_string() == peer)
        .ok_or(Status::Unavailable)?;
    let row = dialog.ok_or(Status::Unavailable)?;
    if row["id"] != peer
        || !matches!(
            row["kind"].as_str(),
            Some("channel" | "group" | "supergroup")
        )
    {
        return Err(Status::Unavailable);
    }
    // Forwarding policy is dialog metadata, not evidence of lost membership.
    let protected = row["protected"].as_bool().ok_or(Status::Unavailable)?;
    let safe = serde_json::json!({"id":peer,"kind":row["kind"],"title":row["title"].as_str(),"username":row["username"].as_str(),"archived":row["archived"]==true,"protected":protected,"favorite":false});
    Ok((id, safe.to_string()))
}

#[tauri::command]
pub async fn tracking_add(
    app: tauri::AppHandle,
    account: String,
    generation: i64,
    peers: Vec<String>,
    proxy: String,
) -> std::result::Result<Vec<Outcome>, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let account = account_id(&account)?;
        if peers.is_empty() {
            return Ok(vec![]);
        }
        let (db, owner, _) = crate::links::download::context(&app)?;
        if owner != account
            || db.tracking(owner).map_err(|_| "跟踪列表不可用")?.generation != generation
        {
            return Err("账号已变更，请重新打开添加窗口");
        }
        let _permit =
            crate::storage::dispatch::direct(0, crate::storage::dispatch::Work::Interact)?;
        crate::links::browse::with_desktop_worker(&app, proxy, |worker, user| {
            if user != account as u64 {
                return Err("账号已变更");
            }
            let rows = crate::workspace::checked_groups(worker, &db, account)?;
            db.add_checked(account, generation, peers, rows)
                .map_err(|e| match e {
                    Error::WrongAccount => "账号已变更，请重新打开添加窗口",
                    _ => "保存跟踪失败，未提交变更",
                })
        })
    })
    .await
    .map_err(|_| "跟踪线程异常")?
}

impl Store {
    fn add_checked(
        &self,
        account: i64,
        expected: i64,
        peers: Vec<String>,
        dialogs: Vec<Value>,
    ) -> Result<Vec<Outcome>> {
        use std::collections::HashMap;
        let current: HashMap<_, _> = dialogs
            .iter()
            .filter_map(|d| Some((d["id"].as_str()?, d)))
            .collect();
        let selected: Vec<_> = peers
            .into_iter()
            .map(|peer| {
                let checked = checked_dialog(&peer, current.get(peer.as_str()).copied());
                (peer, checked)
            })
            .collect();
        self.call(move |db| {
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if generation(&tx,account)?!=expected {return Err(Error::WrongAccount)}
            let mut outcomes=Vec::with_capacity(selected.len());
            let mut rank:i64=tx.query_row("SELECT coalesce(max(sort_key),0) FROM tracked_groups WHERE account=?",[account],|r|r.get(0))?;
            for (peer,checked) in selected {
                let status=match checked {
                    Err(reason)=>reason,
                    Ok((id,dialog))=>{
                        rank=rank.checked_add(1).ok_or(Error::StalePage)?;
                        let added=tx.execute("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(?,?,?,?) ON CONFLICT(account,peer) DO NOTHING",params![account,id,dialog,rank])?;
                        if added==1 {
                            // Outbox and relation must commit together. The scheduler can resume
                            // first-page/statistics preparation after a crash without re-adding.
                            tx.execute("INSERT INTO tracking_prepare(account,peer,revision) VALUES(?,?,1)",[account,id])?;
                            Status::Added
                        } else {
                            let removed:bool=tx.query_row("SELECT removed_at IS NOT NULL FROM tracked_groups WHERE account=? AND peer=?",[account,id],|r|r.get(0))?;
                            if removed { Status::Restore } else { Status::Existing }
                        }
                    }
                };
                outcomes.push(Outcome{peer,status});
            }
            tx.commit()?;
            Ok(outcomes)
        })
    }

    pub fn tracking_pending(&self, account: i64, expected: i64) -> Result<Vec<(i64, i64)>> {
        self.call(move |db| {
            let tx=db.transaction()?;
            if generation(&tx,account)?!=expected {return Err(Error::WrongAccount)}
            let mut q=tx.prepare("SELECT p.peer,p.revision FROM tracking_prepare p JOIN tracked_groups t USING(account,peer,revision)
                WHERE p.account=? AND t.removed_at IS NULL AND t.permission='allowed'
                AND NOT EXISTS(SELECT 1 FROM access_checks a WHERE a.account=t.account AND a.peer=t.peer AND a.revision=t.revision AND a.generation=(SELECT generation FROM login_generation) AND a.retry>unixepoch())
                ORDER BY t.pinned DESC,t.sort_key,t.peer")?;
            let rows=q.query_map([account],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
    }

    pub(crate) fn ack_preparation(
        &self,
        account: i64,
        expected: i64,
        peer: i64,
        revision: i64,
    ) -> Result<bool> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if generation(&tx,account)?!=expected{return Err(Error::WrongAccount)}
            let n=tx.execute("DELETE FROM tracking_prepare WHERE account=? AND peer=? AND revision=? AND EXISTS
                (SELECT 1 FROM tracked_groups t WHERE t.account=tracking_prepare.account AND t.peer=tracking_prepare.peer AND t.revision=tracking_prepare.revision AND removed_at IS NULL AND permission='allowed')",[account,peer,revision])?;
            tx.commit()?;Ok(n==1)
        })
    }
}

#[cfg(test)]
mod batch_two;
#[cfg(test)]
mod tests;

/// Consume one pending head per call so a large batch never monopolizes the metadata worker.
#[tauri::command]
pub async fn tracking_prepare(
    app: tauri::AppHandle,
    account: String,
    generation: i64,
    proxy: String,
) -> std::result::Result<bool, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let account = account_id(&account)?;
        let (db, owner, _) = crate::links::download::context(&app)?;
        if owner != account {
            return Err("账号已变更");
        }
        let pending = || {
            db.tracking_pending(account, generation)
                .map_err(|_| "账号已变更")
        };
        let Some((peer, revision)) = pending()?.first().copied() else {
            return Ok(false);
        };
        let _permit =
            crate::storage::dispatch::direct(peer, crate::storage::dispatch::Work::Screen)?;
        let id = peer.to_string();
        let check = || {
            if !pending()?.contains(&(peer, revision)) {
                return Err("跟踪状态已改变");
            }
            crate::links::access::guard(&db, account, &id)
        };
        crate::links::browse::with_checked_desktop_worker(&app, proxy, check, |worker, user| {
            if user != account as u64 {
                return Err("账号已变更");
            }
            crate::links::access::checked_group(worker, &db, account, &id, check, |_| {})?;
            let prepared =
                crate::links::intake::prepare(&db, account, generation, peer, revision, |req| {
                    check()?;
                    crate::links::access::history(worker, &db, account, &id, req)
                })?;
            if let Some(t) = prepared {
                crate::links::intake::count_hint(&db, t, generation, revision, worker)?;
            }
            Ok(prepared.is_some())
        })
    })
    .await
    .map_err(|_| "跟踪准备异常")?
}
