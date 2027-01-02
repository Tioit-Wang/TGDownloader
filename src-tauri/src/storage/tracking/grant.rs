//! Explicit opt-in from the tracking rail. A grant is not a queue operation.
use super::*;
use crate::storage::discovery::{self, Rule};
use serde::Deserialize;
use serde_json::json;

pub(crate) const SCHEMA: &str = "
CREATE TABLE tracking_grant_scope(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, root TEXT NOT NULL,
 baseline INTEGER NOT NULL CHECK(baseline>0), activated_at INTEGER NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('inherit','media','video','image','all')),
 replacement INTEGER NOT NULL CHECK(replacement IN (0,1)),
 PRIMARY KEY(account,peer), FOREIGN KEY(account,peer) REFERENCES tracking_grants(account,peer)
) STRICT;";

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Choice {
    enabled: bool,
    mode: Mode,
    replacement: bool,
}
#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Inherit,
    Media,
    Video,
    Image,
    All,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    account: String,
    peer: String,
    root: String,
    generation: i64,
    revision: i64,
    grant_revision: i64,
    root_epoch: i64,
    choice: Choice,
    #[serde(default, deserialize_with = "explicit_rules")]
    rules: Option<Option<Rule>>,
}
fn explicit_rules<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Option<Rule>>, D::Error> {
    Option::deserialize(d).map(Some)
}
#[derive(Clone, Copy)]
struct Fence {
    account: i64,
    peer: i64,
    generation: i64,
    relation: i64,
    grant: i64,
    epoch: i64,
}
impl Fence {
    fn check(self, db: &Connection, enabling: bool) -> Result<()> {
        if generation(db, self.account)? != self.generation {
            return Err(Error::WrongAccount);
        }
        let valid = db
            .prepare(
                "SELECT 1 FROM tracked_groups t LEFT JOIN tracking_grants g USING(account,peer)
            JOIN catalog_roots r USING(account) WHERE t.account=? AND t.peer=? AND t.revision=?
            AND t.removed_at IS NULL AND coalesce(g.revision,0)=? AND coalesce(g.enabled,0)<>?
            AND r.epoch=? AND (NOT ? OR t.permission='allowed')",
            )?
            .exists(params![
                self.account,
                self.peer,
                self.relation,
                self.grant,
                enabling,
                self.epoch,
                enabling
            ])?;
        valid.then_some(()).ok_or(Error::StalePage)
    }
}

pub(crate) fn head(peer: &str, data: Value) -> std::result::Result<i32, &'static str> {
    let [message] = data["items"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
    else {
        return Err("无法确定最新消息，未开启订阅");
    };
    let id = message["id"]
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
        .filter(|&v| v > 0)
        .ok_or("最新消息编号无效")?;
    // A descending GetHistory(limit=1) continues from the inspected id,
    // except for the first possible message, whose successor is null.
    let cursor = if id == 1 { Value::Null } else { json!(id) };
    if message["chat"]["id"] != peer
        || crate::links::check_message(message).is_err()
        || data.get("next_cursor") != Some(&cursor)
    {
        return Err("最新消息范围无法核实");
    }
    Ok(id)
}

pub(super) fn remote_head(
    worker: &mut crate::ipc::Worker,
    db: &Store,
    account: i64,
    peer: &str,
) -> std::result::Result<i32, &'static str> {
    if db.cooling(account).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    let reply = crate::links::access::history(
        worker,
        db,
        account,
        peer,
        json!({"method":"history","peer":peer,"page":{"cursor":0,"end":0,"ascending":false,"limit":1}}),
    )?;
    head(peer, reply)
}

impl Store {
    #[cfg(test)]
    fn change_grant(
        &self,
        fence: Fence,
        choice: Choice,
        baseline: Option<i32>,
    ) -> Result<Snapshot> {
        self.commit_grant(fence, choice, baseline, None)
    }
    fn commit_grant(
        &self,
        fence: Fence,
        choice: Choice,
        baseline: Option<i32>,
        rules: Option<Option<Rule>>,
    ) -> Result<Snapshot> {
        self.call(move |db| {
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            fence.check(&tx,choice.enabled)?;
            let (account,peer)=(fence.account,fence.peer);
            tx.execute("INSERT INTO tracking_grants(account,peer,enabled) VALUES(?,?,?)
                ON CONFLICT(account,peer) DO UPDATE SET enabled=excluded.enabled,revision=revision+1",
                params![account,peer,choice.enabled])?;
            // Scope creation belongs inside the fenced transaction, not in
            // preflight: an untracked or stale request must leave no rows.
            tx.execute("INSERT OR IGNORE INTO catalog_groups(account,peer) VALUES(?,?)",[account,peer])?;
            let scope:i64=tx.query_row("SELECT id FROM catalog_groups WHERE account=? AND peer=?",[account,peer],|r|r.get(0))?;
            tx.execute("DELETE FROM catalog_replacement_policy WHERE scope=?",[scope])?;
            if choice.enabled {
                if tx.prepare("SELECT 1 FROM platform_wait WHERE account=? AND until_time>unixepoch()")?.exists([account])? {return Err(Error::StalePage)}
                let latest=baseline.filter(|v|*v>0).ok_or(Error::StalePage)?;
                let mode=serde_json::to_value(choice.mode).map_err(|_|Error::StalePage)?;
                tx.execute("INSERT INTO tracking_grant_scope(account,peer,root,baseline,activated_at,mode,replacement)
                    SELECT account,?,root,?,unixepoch(),?,? FROM catalog_roots WHERE account=?
                    ON CONFLICT(account,peer) DO UPDATE SET root=excluded.root,baseline=excluded.baseline,
                    activated_at=excluded.activated_at,mode=excluded.mode,replacement=excluded.replacement",
                    params![peer,latest,mode.as_str(),choice.replacement,account])?;
                let rules=rules.unwrap_or_else(||Rule::legacy(mode.as_str().unwrap_or("inherit")));
                discovery::activate(&tx, account, peer, rules)?;
                if choice.replacement {
                    tx.execute("INSERT INTO catalog_replacement_policy VALUES(?,(SELECT coalesce(max(id),0) FROM catalog_replacements))",[scope])?;
                }
            }
            let view=snapshot(&tx,account)?;
            tx.commit()?;
            Ok(view)
        })
    }
}

#[tauri::command]
pub async fn tracking_grant(
    app: tauri::AppHandle,
    request: Request,
    proxy: String,
) -> std::result::Result<Snapshot, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let account = account_id(&request.account)?;
        let peer = request
            .peer
            .parse::<i64>()
            .ok()
            .filter(|p| *p < 0 && p.to_string() == request.peer)
            .ok_or("群组编号无效")?;
        let (db, owner, root) = crate::links::download::context(&app)?;
        if account != owner || request.root != root {
            return Err("账号或目录已改变");
        }
        let fence = Fence {
            account,
            peer,
            generation: request.generation,
            relation: request.revision,
            grant: request.grant_revision,
            epoch: request.root_epoch,
        };
        let choice = request.choice;
        if let Some(Some(rule)) = &request.rules {
            rule.validate().map_err(|_| "订阅规则或相对目录无效")?;
        }
        db.call(move |db| fence.check(db, choice.enabled))
            .map_err(|_| "跟踪或订阅状态已改变，请重新打开菜单")?;
        let baseline = if choice.enabled {
            let _permit =
                crate::storage::dispatch::direct(peer, crate::storage::dispatch::Work::Screen)?;
            let verify = || {
                db.call(move |db| fence.check(db, true))
                    .map_err(|_| "跟踪或订阅状态已改变，请重新打开菜单")?;
                crate::links::access::guard(&db, account, &request.peer)
            };
            Some(crate::links::browse::with_checked_desktop_worker(
                &app,
                proxy,
                verify,
                |worker, user| {
                    if user != account as u64 {
                        return Err("账号已变更");
                    }
                    crate::links::access::checked_group(
                        worker,
                        &db,
                        account,
                        &request.peer,
                        verify,
                        |_| {},
                    )?;
                    verify()?;
                    remote_head(worker, &db, account, &request.peer)
                },
            )?)
        } else {
            None
        };
        db.commit_grant(fence, choice, baseline, request.rules)
            .map_err(|_| "授权未提交，请核对跟踪、账号及目录状态")
    })
    .await
    .map_err(|_| "订阅操作异常")?
}

#[cfg(test)]
mod tests;
