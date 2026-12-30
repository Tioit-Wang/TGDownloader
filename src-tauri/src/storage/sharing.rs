//! Sharing is account-scoped. A digest is evidence, never a unique destination.
use super::{Error, Result, Store, queue::Job};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::fs::File;
mod candidate;
mod intent;
pub(crate) use candidate::{candidates, verified_file};
pub(crate) use intent::{INTENT_SCHEMA, reserved};

pub(super) const SCHEMA: &str = include_str!("sharing/schema.sql");

fn policy(db: &Connection, account: i64, peer: Option<i64>) -> Result<Value> {
    if peer == Some(0) {
        return Err(Error::StalePage);
    }
    db.query_row(
        "SELECT coalesce(g.policy,'mark'),p.policy FROM active_accounts a
         LEFT JOIN sharing_policy g ON g.account=a.id AND g.peer=0
         LEFT JOIN sharing_policy p ON p.account=a.id AND p.peer=? WHERE a.id=?",
        params![peer, account],
        |r| {
            let global = r.get::<_, String>(0)?;
            let local = r.get::<_, Option<String>>(1)?;
            Ok(json!({"global":global,"override":local,
                "effective":local.as_ref().unwrap_or(&global),
                "source":if local.is_some(){"group"}else{"global"}}))
        },
    )
    .optional()?
    .ok_or(Error::WrongAccount)
}

impl Store {
    pub(crate) fn sharing_policy(&self, account: i64, peer: Option<i64>) -> Result<Value> {
        self.call(move |db| policy(db, account, peer))
    }

    pub(crate) fn set_sharing_policy(
        &self,
        account: i64,
        peer: Option<i64>,
        value: Option<String>,
    ) -> Result<Value> {
        if peer == Some(0)
            || !matches!(value.as_deref(), Some("mark" | "review") | None)
            || (peer.is_none() && value.is_none())
        {
            return Err(Error::StalePage);
        }
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if let Some(value) = value {
                tx.execute("INSERT INTO sharing_policy VALUES(?,?,?) ON CONFLICT(account,peer) DO UPDATE SET policy=excluded.policy",params![account,peer.unwrap_or(0),value])?;
            } else {
                tx.execute("DELETE FROM sharing_policy WHERE account=? AND peer=?",params![account,peer])?;
            }
            let result = policy(&tx,account,peer)?;
            tx.commit()?;
            Ok(result)
        })
    }
}

/// Called only for internal lookup receipts, under complete_job's IMMEDIATE lock.
/// Keep the open handle through commit so Windows denies edits and replacement.
pub(super) fn verify_reuse(
    tx: &rusqlite::Transaction<'_>,
    job: &Job,
    receipt: &Value,
) -> Result<Option<File>> {
    // Stale leases are handled by complete_job's guarded UPDATE (false).
    let Some((root, save_copy)) = tx
        .query_row(
            "SELECT root,save_copy FROM tasks WHERE account=? AND rowid=? AND attempt=?
         AND state='downloading' AND write_authorized=1",
            params![job.account, job.id, job.attempt],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let Some(token) = receipt.get("sharing_generation") else {
        // A shared hit is not an engine-owned transfer. Dropping its token
        // must not downgrade it to an ordinary completion.
        if receipt["owns_file"] != true && receipt["reused"] == receipt["bytes"] {
            return Err(Error::StalePage);
        }
        if !save_copy {
            return Ok(None);
        }
        let path = receipt["file"].as_str().ok_or(Error::StalePage)?;
        if receipt["owns_file"] != true || reserved(tx, path)? || !tx.prepare_cached(
            "SELECT 1 FROM tasks t WHERE t.rowid=? AND t.account IN (SELECT id FROM active_accounts)
             AND NOT EXISTS(SELECT 1 FROM workspace_roots w WHERE w.account=t.account AND w.root<>t.root)
             AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=t.account AND g.peer=t.peer
                         AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))")?.exists([job.id])? {
            return Err(Error::StalePage);
        }
        return verified_file(
            &root,
            path,
            job.row["path"].as_str().ok_or(Error::StalePage)?,
            receipt["bytes"].as_i64().ok_or(Error::StalePage)?,
            receipt["sha256"].as_str().ok_or(Error::StalePage)?,
        )
        .map(Some);
    };
    if save_copy || receipt["owns_file"] == true || receipt["reused"] != receipt["bytes"] {
        return Err(Error::StalePage);
    }
    let generation = token.as_i64().ok_or(Error::StalePage)?;
    let path = receipt["file"].as_str().ok_or(Error::StalePage)?;
    let digest = receipt["sha256"].as_str().ok_or(Error::StalePage)?;
    let bytes = receipt["bytes"].as_i64().ok_or(Error::StalePage)?;
    let hit = candidates(tx, job)?
        .into_iter()
        .find(|c| {
            c.path == path && c.digest == digest && c.bytes == bytes && c.generation == generation
        })
        .ok_or(Error::StalePage)?;
    let handle = hit.open()?;
    let relative = hit.relative;
    tx.execute("INSERT OR REPLACE INTO sharing_bindings SELECT account,peer,message,media,?,?,? FROM tasks WHERE account=? AND rowid=?",
        params![path,digest,relative,job.account,job.id])?;
    Ok(Some(handle))
}

#[cfg(test)]
mod tests;

#[tauri::command]
pub async fn sharing_policy(
    app: tauri::AppHandle,
    account: String,
    peer: Option<String>,
    write: bool,
    policy: Option<String>,
) -> std::result::Result<Value, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, owner, _) = crate::links::download::context(&app)?;
        if account != owner.to_string() {
            return Err("账号已改变");
        }
        let group = peer
            .as_deref()
            .map(|raw| {
                raw.parse::<i64>()
                    .ok()
                    .filter(|n| *n < 0 && n.to_string() == raw)
                    .ok_or("群组无效")
            })
            .transpose()?;
        if let Some(peer) = peer
            && !db
                .tracking(owner)
                .map_err(|_| "账号已改变")?
                .groups
                .iter()
                .any(|r| r.peer == peer && !r.removed)
        {
            return Err("未跟踪该群组");
        }
        if write {
            db.set_sharing_policy(owner, group, policy)
        } else {
            db.sharing_policy(owner, group)
        }
        .map_err(|_| "无法读取或保存去重策略")
    })
    .await
    .map_err(|_| "去重策略处理异常")?
}
