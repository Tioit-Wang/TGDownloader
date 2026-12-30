//! User actions on existing relationships. Only a fresh dialog can restore one.
use super::*;
use serde::Deserialize;

pub(crate) const SCHEMA: &str = "
ALTER TABLE tracked_groups ADD COLUMN visited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracked_groups ADD COLUMN read_through INTEGER NOT NULL DEFAULT 0;
CREATE INDEX catalog_unread ON catalog_items(scope,message,published);";

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Pin {
        enabled: bool,
    },
    Move {
        target: String,
    },
    Visit,
    Read,
    ReadAll,
    Remove,
    Restore,
    RestoreSubscription {
        #[serde(rename = "catchUp")]
        catch_up: bool,
    },
    Telegram,
}
fn numeric(peer: &str) -> Result<i64> {
    peer.parse::<i64>()
        .ok()
        .filter(|v| *v < 0 && v.to_string() == peer)
        .ok_or(Error::StalePage)
}
fn telegram(dialog: &str, peer: i64) -> Result<String> {
    let d: Value = serde_json::from_str(dialog).map_err(|_| Error::StalePage)?;
    if let Some(name) = d["username"].as_str().filter(|s| {
        (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    }) {
        return Ok(format!("tg://resolve?domain={name}"));
    }
    let n = peer.checked_neg().ok_or(Error::StalePage)?;
    let url = match d["kind"].as_str() {
        Some("group") => format!("tg://openmessage?chat_id={n}"),
        Some("channel" | "supergroup") if n > 1_000_000_000_000 => {
            format!("tg://openmessage?chat_id={}", n - 1_000_000_000_000)
        }
        _ => return Err(Error::StalePage),
    };
    Ok(url)
}
impl Store {
    pub(super) fn manage_tracking(
        &self,
        account: i64,
        epoch: i64,
        peer: Option<String>,
        revision: Option<i64>,
        action: Action,
        verified: Option<String>,
    ) -> Result<Option<String>> {
        self.manage_verified(account, epoch, peer, revision, action, verified, None)
    }

    pub(super) fn manage_verified(
        &self,
        account: i64,
        epoch: i64,
        peer: Option<String>,
        revision: Option<i64>,
        action: Action,
        verified: Option<String>,
        head: Option<i32>,
    ) -> Result<Option<String>> {
        self.call(move|c|{
            let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if generation(&tx,account)?!=epoch{return Err(Error::WrongAccount)}
            let read="UPDATE tracked_groups SET read_through=max(read_through,coalesce((SELECT max(message) FROM catalog_items i JOIN catalog_groups g ON i.scope=g.id WHERE g.account=tracked_groups.account AND g.peer=tracked_groups.peer),0)) WHERE account=?1 AND removed_at IS NULL AND (?2 IS NULL OR peer=?2)";
            if matches!(action,Action::ReadAll){
                if peer.is_some()||revision.is_some(){return Err(Error::StalePage)}
                tx.execute(read,params![account,Option::<i64>::None])?;tx.commit()?;return Ok(None);
            }
            let id=numeric(peer.as_deref().ok_or(Error::StalePage)?)?;
            let (removed,pinned,dialog):(bool,bool,String)=tx.query_row("SELECT removed_at IS NOT NULL,pinned,dialog FROM tracked_groups WHERE account=? AND peer=? AND revision=?",params![account,id,revision],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            if removed!=matches!(action,Action::Restore|Action::RestoreSubscription{..}){return Err(Error::StalePage)}
            match action {
                Action::ReadAll=>unreachable!(),
                Action::Telegram=>return telegram(&dialog,id).map(Some),
                Action::Pin{enabled}=>{tx.execute("UPDATE tracked_groups SET pinned=? WHERE account=? AND peer=?",params![enabled,account,id])?;},
                Action::Visit=>{tx.execute("UPDATE tracked_groups SET visited=max(CAST(unixepoch('subsec')*1000 AS INTEGER),1+(SELECT max(visited) FROM tracked_groups WHERE account=?1)) WHERE account=?1 AND peer=?2",[account,id])?;},
                Action::Read=>{tx.execute(read,[account,id])?;},
                Action::Move{target}=>{
                    let target=numeric(&target)?;
                    let mut seq=tx.prepare("SELECT peer,sort_key FROM tracked_groups WHERE account=? AND removed_at IS NULL AND pinned=? ORDER BY sort_key,peer")?.query_map(params![account,pinned],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    let from=seq.iter().position(|x|x.0==id).ok_or(Error::StalePage)?;
                    let to=seq.iter().position(|x|x.0==target).ok_or(Error::StalePage)?;
                    let slots=seq.iter().map(|x|x.1).collect::<Vec<_>>();
                    let moving=seq.remove(from);seq.insert(to,moving);
                    for ((peer,old),rank) in seq.into_iter().zip(slots){
                        if rank!=old {tx.execute("UPDATE tracked_groups SET sort_key=? WHERE account=? AND peer=?",[rank,account,peer])?;}
                    }
                }
                Action::Remove|Action::Restore|Action::RestoreSubscription{..}=>{
                    if removed {
                        crate::storage::access::guard(&tx,account,id)?;
                        let safe=verified.ok_or(Error::StalePage)?;
                        let d:Value=serde_json::from_str(&safe).map_err(|_|Error::StalePage)?;
                        checked_dialog(&id.to_string(),Some(&d)).map_err(|_|Error::StalePage)?;
                        let catch_up=match action {Action::RestoreSubscription{catch_up}=>Some(catch_up),_=>None};
                        restore::reopen(&tx,account,id,catch_up,head)?;
                        tx.execute("UPDATE tracked_groups SET removed_at=NULL,permission='allowed',dialog=?,revision=revision+1 WHERE account=? AND peer=?",params![safe,account,id])?;
                        tx.execute("INSERT INTO tracking_prepare SELECT account,peer,revision FROM tracked_groups WHERE account=? AND peer=? ON CONFLICT(account,peer) DO UPDATE SET revision=excluded.revision",[account,id])?;
                    }else{
                        tx.execute("UPDATE tracked_groups SET removed_at=unixepoch(),revision=revision+1 WHERE account=? AND peer=?",[account,id])?;
                        restore::freeze(&tx,account,id)?;
                        tx.execute("DELETE FROM tracking_prepare WHERE account=? AND peer=?",[account,id])?;
                    }
                    tx.execute("UPDATE catalog_groups SET revision=revision+1 WHERE account=? AND peer=?",[account,id])?;
                    if generation(&tx,account)?!=epoch{return Err(Error::WrongAccount)}
                }
            }
            tx.commit()?;Ok(None)
        })
    }
}

#[tauri::command]
pub async fn tracking_manage(
    app: tauri::AppHandle,
    account: String,
    generation: i64,
    peer: Option<String>,
    revision: Option<i64>,
    action: Action,
    proxy: String,
) -> std::result::Result<Snapshot, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let account = account_id(&account)?;
        let (db, user, _) = crate::links::download::context(&app)?;
        if user != account
            || db
                .tracking(account)
                .map_err(|_| "无法读取跟踪列表")?
                .generation
                != generation
        {
            return Err("账号已变更");
        }
        let mut revision=revision;
        let (verified, head) = if matches!(action, Action::Restore | Action::RestoreSubscription { .. }) {
            let id = peer.as_deref().ok_or("群组无效")?;
            let key=numeric(id).map_err(|_|"群组无效")?;
            let expected=revision.ok_or("跟踪状态已改变")?;
            let check=|version:i64|db.call(move |db| {
                if self::generation(db,account)?!=generation || !db.prepare(
                    "SELECT 1 FROM tracked_groups WHERE account=? AND peer=? AND revision=? AND removed_at IS NOT NULL"
                )?.exists([account,key,version])? {return Err(Error::StalePage)}
                Ok(())
            }).map_err(|_| "跟踪状态已改变");
            check(expected)?;
            let (result,row)=crate::links::access::verify_access(&app,&db,account,key,(generation,expected),proxy.clone())?;
            match result["status"].as_str() {
                Some("verified") if result["permission"]=="allowed"=>(),
                Some("cooling")=>return Err("平台等待尚未结束，未恢复跟踪"),
                Some("verified")=>return Err("无法访问或群组限制保存，未恢复跟踪"),
                _=>return Err("暂时无法核验，未恢复跟踪"),
            }
            let version=result["revision"].as_i64().ok_or("跟踪状态已改变")?;
            revision=Some(version);
            let (_,dialog)=checked_dialog(id,row.as_ref()).map_err(|_|"无法核验群组")?;
            let head=if matches!(action,Action::RestoreSubscription{catch_up:false}) {
                let _permit=crate::storage::dispatch::direct(key,crate::storage::dispatch::Work::Interact)?;
                let verify=|| {check(version)?;crate::links::access::guard(&db,account,id)};
                Some(crate::links::browse::with_checked_desktop_worker(&app,proxy,verify,|worker,owner|{
                    if owner!=user as u64{return Err("账号已改变")}
                    verify()?;
                    grant::remote_head(worker,&db,account,id)
                })?)
            } else {None};
            (Some(dialog),head)
        } else {
            (None, None)
        };
        if let Some(url) = db
            .manage_verified(account, generation, peer, revision, action, verified, head)
            .map_err(|_| "跟踪状态已改变，请刷新后重试")?
        {
            crate::workspace::open_external(std::ffi::OsStr::new(&url))
                .map_err(|_| "无法打开 Telegram")?;
        }
        db.tracking(account).map_err(|_| "跟踪列表读取失败")
    })
    .await
    .map_err(|_| "管理跟踪线程异常")?
}

#[cfg(test)]
mod tests;
