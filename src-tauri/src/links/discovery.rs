//! Notifications are hints only. Always fetch one verified, ordered history page.
use super::{Result, history::Candidate, intake};
use crate::storage::{
    Store,
    discovery::{Control, Fence, State},
    dispatch::{self, Work},
    tracking::grant::head,
};
use serde_json::{Value, json};
use tauri::AppHandle;
const STALE: &str = "请刷新订阅状态并核对账号、目录、权限或平台等待";
pub mod watch;
fn context(app: &AppHandle, account: &str) -> Result<(std::sync::Arc<Store>, i64)> {
    let (db, id, _) = super::download::context(app)?;
    if account != id.to_string() {
        return Err(STALE);
    }
    Ok((db, id))
}
fn fetch(app: &AppHandle, db: &Store, f: Fence, proxy: String, request: Value) -> Result<Value> {
    let account = f.account;
    super::access::guard(db, account, &f.peer.to_string())?;
    db.call(move |db| f.check(db)).map_err(|_| STALE)?;
    super::browse::with_desktop_worker(app, proxy, |worker, user| {
        if user != account as u64 {
            return Err(STALE);
        }
        verified_history(worker, db, f, request)
    })
}
pub(crate) fn verified_history(
    worker: &mut crate::ipc::Worker,
    db: &Store,
    f: Fence,
    request: Value,
) -> Result<Value> {
    let peer = f.peer.to_string();
    let verify = || db.call(move |db| f.check(db)).map_err(|_| STALE);
    super::access::checked_group(worker, db, f.account, &peer, verify, |_| {})?;
    verify()?;
    super::access::history(worker, db, f.account, &peer, request)
}
#[tauri::command]
pub async fn discovery_state(app: AppHandle, account: String) -> Result<State> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, id) = context(&app, &account)?;
        db.discovery_state(id).map_err(|_| STALE)
    })
    .await
    .map_err(|_| STALE)?
}
#[tauri::command]
pub async fn discovery_control(app: AppHandle, request: Control, proxy: String) -> Result<State> {
    tauri::async_runtime::spawn_blocking(move||{
        let (db,id)=context(&app,&request.account)?;
        if !request.remote() {
            // Serialize both edges of an index pause with direct commits. Do
            // not cancel a discovery tick, foreground read or explicit sync.
            if let Ok(peer) = request.peer() {
                let mut d = dispatch::SHARED.lock().map_err(|_| STALE)?;
                let state = db.discovery_control(id, request, None).map_err(|_| STALE)?;
                d.cancel_idle(id, peer);
                return Ok(state);
            }
            return db.discovery_control(id,request,None).map_err(|_|STALE)
        }
        let peer=request.peer().map_err(|_|STALE)?;
        let f=db.discovery_fence(id,peer).map_err(|_|STALE)?;
        request.verify(f).map_err(|_|STALE)?;
        let _permit=dispatch::direct(peer,Work::Discovery)?;
        let peer=peer.to_string();
        let raw=fetch(&app,&db,f,proxy,json!({"method":"history","peer":peer,"page":{"cursor":0,"end":0,"ascending":false,"limit":1}}))?;
        let latest=head(&peer,raw).map_err(|_|"暂停或恢复边界待核验，订阅状态未改变")?;
        db.discovery_control(id,request,Some((f,latest))).map_err(|_|STALE)
    }).await.map_err(|_|STALE)?
}
pub(crate) fn commit(db: &Store, f: Fence, raw: Value) -> Result<bool> {
    let ticket = db.catalog_ticket(f.account, f.peer).map_err(|_| STALE)?;
    if ticket.epoch != f.epoch {
        return Err(STALE);
    }
    let (page, rows) =
        intake::scanned_page(ticket, raw, f.cursor)?.ok_or("暂无有效订阅覆盖范围，稍后重试")?;
    db.discovery_page(f, page, rows).map_err(|_| STALE)
}
#[tauri::command]
pub async fn discovery_tick(
    app: AppHandle,
    account: String,
    peer: String,
    proxy: String,
) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, id) = context(&app, &account)?;
        let group = peer
            .parse::<i64>()
            .ok()
            .filter(|p| *p < 0 && p.to_string() == peer)
            .ok_or(STALE)?;
        let f = db.discovery_fence(id, group).map_err(|_| STALE)?;
        if !f.active() {
            return Ok(false);
        }
        let _permit = dispatch::direct(group, Work::Discovery)?;
        let raw = fetch(
            &app,
            &db,
            f,
            proxy,
            Candidate::new(f.cursor)?.request(&peer),
        )?;
        commit(&db, f, raw)
    })
    .await
    .map_err(|_| STALE)?
}
