//! Only a peer-bound wire rejection can revoke access. The engine may omit
//! unresolvable dialogs even from a successfully paginated snapshot.
use super::{Kind, Result, Worker, browse, download, group_id};
use crate::storage::{
    Store,
    access::{Check, Evidence, Start},
    dispatch::{self, Work},
};
use serde_json::{Value, json};
use std::time::Duration;
const STALE: &str = "权限核验已过期或暂不可用";

fn parameters(
    account: &str,
    peer: &str,
    generation: i64,
    revision: i64,
    proxy: &str,
) -> Result<(i64, i64)> {
    crate::proxy::endpoint(proxy)?;
    group_id(peer)?;
    let id = account
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == account)
        .ok_or(STALE)?;
    if generation <= 0 || revision <= 0 {
        return Err(STALE);
    }
    Ok((id, peer.parse().map_err(|_| STALE)?))
}
fn dialog(groups: &[Value], peer: &str) -> Evidence {
    let mut rows = groups.iter().filter(|r| r["id"] == peer);
    let Some(row) = rows.next() else {
        return Evidence::Unavailable;
    };
    if rows.next().is_some()
        || !matches!(
            row["kind"].as_str(),
            Some("channel" | "group" | "supergroup")
        )
    {
        return Evidence::Unavailable;
    }
    match row["protected"].as_bool() {
        Some(_) => Evidence::Allowed,
        None => Evidence::Unavailable,
    }
}
fn rejection(code: &Value) -> Evidence {
    match code.as_str() {
        Some("channel_private") => Evidence::Lost,
        _ => Evidence::Unavailable,
    }
}
// Preserve the request id and the original wire type before UI translation.
fn directed(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    req: Value,
    received: impl FnOnce(Option<&Value>),
) -> Result<(Evidence, Option<Value>)> {
    let frame = worker
        .send(req, Duration::from_secs(40))
        .and_then(|id| worker.receive().map(|event| (id, event)));
    let (id, event) = match frame {
        Ok(pair) => pair,
        Err(error) => {
            received(None);
            return Err(super::ipc_failure(error));
        }
    };
    received((event.id == id && event.kind == Kind::Result).then_some(&event.data));
    if event.id != id {
        return Err(STALE);
    }
    match event.kind {
        Kind::Result => Ok((Evidence::Allowed, Some(event.data))),
        Kind::Error
            if matches!(
                event.data.as_str(),
                Some(super::PLATFORM_WAIT | "transport_flood")
            ) =>
        {
            db.scan_wait(account, download::wait_seconds(worker))
                .map_err(|_| "保存冷却失败")?;
            Ok((Evidence::Unavailable, None))
        }
        Kind::Error => Ok((rejection(&event.data), None)),
        _ => Err(STALE),
    }
}
fn probe(worker: &mut Worker, db: &Store, t: Check, listed: bool) -> Result<Evidence> {
    t.live(db).map_err(|_| STALE)?;
    let peer = t.peer.to_string();
    let (evidence, row) = directed(
        worker,
        db,
        t.account,
        json!({"method":"catalog_counts","peer":peer}),
        |_| {},
    )?;
    match row {
        Some(r)
            if listed
                && r["peer"] == peer
                && r.get("estimate").is_some_and(|n| {
                    n.is_null() || n.as_u64().is_some_and(|n| n <= i32::MAX as u64)
                }) =>
        {
            Ok(Evidence::Allowed)
        }
        Some(_) => Ok(Evidence::Unavailable),
        None => Ok(evidence),
    }
}
fn active(
    db: &Store,
    account: i64,
    peer: i64,
    expected: (i64, i64),
    run: impl FnOnce(Check) -> Result<Evidence>,
) -> Result<Value> {
    match db
        .access_start(account, peer, Some(expected))
        .map_err(|_| STALE)?
    {
        Start::Stop(v) => Ok(v),
        Start::Untracked => Err(STALE),
        Start::Probe(t) => t
            .finish(db, run(t).unwrap_or(Evidence::Unavailable))
            .map_err(|_| STALE),
    }
}
// A restore is explicit foreground intent too. Require the same positive
// evidence as a manual check, not just a possibly stale dialog list.
pub(crate) fn verify_access(
    app: &tauri::AppHandle,
    db: &Store,
    id: i64,
    key: i64,
    expected: (i64, i64),
    proxy: String,
) -> Result<(Value, Option<Value>)> {
    let peer = key.to_string();
    let mut verified = None;
    let result = active(db, id, key, expected, |t| {
        let _permit = dispatch::direct(key, Work::Interact)?;
        let verify = || t.live(db).map_err(|_| STALE);
        browse::with_checked_desktop_worker(app, proxy, verify, |worker, owner| {
            if owner != id as u64 {
                return Err(STALE);
            }
            let rows = crate::workspace::checked_groups_guarded(worker, db, id, verify, |_| {})?;
            match dialog(&rows, &peer) {
                Evidence::Allowed => {
                    let e = probe(worker, db, t, true)?;
                    if e == Evidence::Allowed {
                        verified = rows.into_iter().find(|r| r["id"] == peer);
                    }
                    Ok(e)
                }
                _ if !rows.iter().any(|r| r["id"] == peer) => probe(worker, db, t, false),
                _ => Ok(Evidence::Unavailable),
            }
        })
    })?;
    Ok((result, verified))
}
#[tauri::command]
pub async fn tracking_check(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    generation: i64,
    revision: i64,
    proxy: String,
) -> Result<Value> {
    let (id, key) = parameters(&account, &peer, generation, revision, &proxy)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, _) = download::context(&app)?;
        if id != user {
            return Err(STALE);
        }
        verify_access(&app, &db, id, key, (generation, revision), proxy).map(|(v, _)| v)
    })
    .await
    .map_err(|_| STALE)?
}

pub(crate) fn guard(db: &Store, account: i64, peer: &str) -> Result<()> {
    group_id(peer)?;
    db.access_guard(account, peer.parse().map_err(|_| STALE)?)
        .map_err(|_| STALE)
}
fn background(db: &Store, account: i64, peer: &str) -> Result<Option<Check>> {
    group_id(peer)?;
    match db
        .access_start(account, peer.parse().map_err(|_| STALE)?, None)
        .map_err(|_| STALE)?
    {
        Start::Probe(t) => Ok(Some(t)),
        Start::Untracked => Ok(None),
        Start::Stop(_) => Err(STALE),
    }
}
pub(super) fn scan_guard(db: &Store, account: i64, peer: &str) -> Result<()> {
    group_id(peer)?;
    db.scan_access_guard(account, peer.parse().map_err(|_| STALE)?)
        .map_err(|_| STALE)
}
/// Share a paginated dialogs snapshot across a legacy multi-group scan.
/// Bind the evidence before I/O; a late snapshot cannot revoke a newer login.
pub(super) fn scan_groups(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peers: &[String],
) -> Result<Vec<String>> {
    let targets: Vec<_> = peers
        .iter()
        .filter_map(|peer| {
            scan_guard(db, account, peer).ok()?;
            background(db, account, peer)
                .ok()
                .map(|ticket| (peer, ticket))
        })
        .collect();
    let live = |(peer, ticket): &(&String, Option<Check>)| {
        scan_guard(db, account, peer).is_ok() && ticket.is_none_or(|t| t.live(db).is_ok())
    };
    let rows = crate::workspace::checked_groups_guarded(
        worker,
        db,
        account,
        || targets.iter().any(live).then_some(()).ok_or(STALE),
        |_| {},
    );
    let mut allowed = Vec::new();
    for (peer, ticket) in targets {
        let evidence = rows
            .as_ref()
            .map_or(Evidence::Unavailable, |r| dialog(r, peer));
        if let Some(t) = ticket
            && t.finish(db, evidence).is_err()
        {
            continue;
        }
        if evidence == Evidence::Allowed && scan_guard(db, account, peer).is_ok() {
            allowed.push(peer.clone());
        }
    }
    rows?;
    if allowed.is_empty() {
        return Err("会话暂不可访问，未推进扫描进度");
    }
    Ok(allowed)
}

pub(crate) fn checked_group(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peer: &str,
    check: impl FnMut() -> Result<()>,
    received: impl FnMut(crate::links::idle::meter::Receipt),
) -> Result<()> {
    checked_dialog(worker, db, account, peer, check, received, false)
}

pub(super) fn checked_dialog(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peer: &str,
    mut check: impl FnMut() -> Result<()>,
    received: impl FnMut(crate::links::idle::meter::Receipt),
    targeted: bool,
) -> Result<()> {
    check()?;
    let ticket = background(db, account, peer)?;
    let mut verify = || {
        check()?;
        if let Some(t) = ticket {
            t.live(db).map_err(|_| STALE)?;
        }
        Ok(())
    };
    let rows = (|| {
        if targeted {
            verify()?;
            let result = super::query(worker, json!({"method":"cover_dialog","peer":peer}));
            let row = super::enforce_wait(db, account, worker, result)?;
            crate::diagnostics::mark("cover-target", u64::from(!row.is_null()), 0);
            // Only an explicit absence of an address/dialog allows a fresh
            // snapshot. Never turn a wait, denial or malformed reply into one.
            if !row.is_null() {
                if row["id"] != peer {
                    return Err(STALE);
                }
                return Ok(vec![row]);
            }
        }
        crate::workspace::checked_groups_metered(worker, db, account, &mut verify, received)
    })();
    let evidence = match &rows {
        Ok(rows) if verify().is_ok() => {
            if let Some(t) = ticket
                && !rows.iter().any(|r| r["id"] == peer)
            {
                probe(worker, db, t, false).unwrap_or(Evidence::Unavailable)
            } else {
                dialog(rows, peer)
            }
        }
        _ => Evidence::Unavailable,
    };
    if let Some(t) = ticket {
        if t.finish(db, evidence).map_err(|_| STALE)?["status"] == "cooling" {
            return Err(STALE);
        }
    }
    rows?;
    match evidence {
        Evidence::Allowed => check(),
        _ => Err(STALE),
    }
}
pub(crate) fn history(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peer: &str,
    request: Value,
) -> Result<Value> {
    history_measured(worker, db, account, peer, request, |_| {})
}
pub(crate) fn history_measured(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peer: &str,
    request: Value,
    received: impl FnOnce(u64),
) -> Result<Value> {
    history_receipt(worker, db, account, peer, request, |r| {
        received(r.measured())
    })
}
pub(crate) fn history_receipt(
    worker: &mut Worker,
    db: &Store,
    account: i64,
    peer: &str,
    request: Value,
    received: impl FnOnce(crate::links::idle::meter::Receipt),
) -> Result<Value> {
    if request["method"] != "history" || request["peer"] != peer {
        return Err(STALE);
    }
    let ticket = background(db, account, peer)?;
    if let Some(t) = ticket {
        t.live(db).map_err(|_| STALE)?;
    }
    let answer = directed(worker, db, account, request, |data| {
        received(crate::links::idle::meter::Receipt::history(data))
    });
    let e = answer
        .as_ref()
        .map(|(e, _)| *e)
        .unwrap_or(Evidence::Unavailable);
    if let Some(t) = ticket {
        if t.finish(db, e).map_err(|_| STALE)?["status"] == "cooling" {
            return Err("平台等待尚未结束");
        }
    }
    answer?.1.ok_or(STALE)
}

#[cfg(test)]
mod tests;
