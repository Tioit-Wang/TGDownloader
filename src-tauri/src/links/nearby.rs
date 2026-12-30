//! Seek by date through the existing, bounded history protocol. Probes are
//! observations only: neither the skipped IDs nor adjacent probes are coverage.
use super::{Result, browse, download, history::Candidate, intake};
use crate::storage::{
    catalog::{Page, Ticket},
    dispatch::{self, Work},
};
use serde_json::{Value, json};

type Batch = (Page, Vec<Value>);

// History has an exclusive ID cursor, not an offset-date operation. Bisect
// monotonically increasing publication dates, keeping only the closest page.
fn seek(
    ticket: Ticket,
    newest: i32,
    from: i64,
    to: i64,
    mut fetch: impl FnMut(Value) -> Result<Value>,
) -> Result<Option<Batch>> {
    let mut low = 1;
    let mut high = newest;
    let mut best = None;
    let mut distance = i64::MAX;
    while low <= high {
        let mid = low + (high - low) / 2;
        let before = mid.checked_add(1);
        let raw = fetch(Candidate::new(before)?.request(&ticket.peer.to_string()))?;
        let items = raw["items"].as_array().ok_or("历史页无效")?;
        let Some(first) = items.first() else {
            low = mid.checked_add(1).ok_or("历史范围无效")?;
            continue;
        };
        let date = |m: &Value| {
            m["date"]
                .as_i64()
                .filter(|n| (0..=i32::MAX as i64).contains(n))
                .ok_or("历史日期无效")
        };
        let latest = date(first)?;
        let oldest = date(items.last().unwrap())?;
        let last_id = items.last().unwrap()["id"].as_i64().ok_or("历史页无效")?;
        // Passing None keeps the observed upper bound (not mid or the previous
        // cursor). Clip the lower bound to the last actual unfiltered message.
        let (mut page, rows) = intake::scanned_page(ticket, raw, None)?.ok_or("历史页无效")?;
        if page.scanned.hi > mid || latest < oldest {
            return Err("历史页范围异常");
        }
        page.scanned.lo = i32::try_from(last_id).map_err(|_| "历史页无效")?;
        let delta = (from - latest).max(oldest - to).max(0);
        if latest < from {
            if let Some(next) = mid.checked_add(1) {
                low = next
            } else {
                return Ok(Some((page, rows)));
            }
        } else {
            high = page.scanned.lo - 1
        }
        if delta < distance {
            distance = delta;
            best = Some((page, rows));
        }
        if delta == 0 {
            break;
        }
    }
    Ok(best)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn catalog_nearby(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    proxy: String,
    from: i64,
    to: i64,
    visit: Option<String>,
) -> Result<Value> {
    if from < 0 || from > to || to > 9_007_199_254_740_991 {
        return Err("日期范围无效");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, selected) = download::context(&app)?;
        if user.to_string() != account || selected != root {
            return Err("账号或目录已改变");
        }
        let id = peer
            .parse::<i64>()
            .ok()
            .filter(|n| *n < 0 && n.to_string() == peer)
            .ok_or("群组编号无效")?;
        let grant @ (generation, revision, epoch) =
            db.browse_scope(user, id, visit.as_deref(), false)?;
        let mut permit = dispatch::direct(id, Work::Screen)?;
        let cancelled = permit.cancellation();
        let check = || {
            if cancelled.load(std::sync::atomic::Ordering::Acquire)
                || db.browse_scope(user, id, visit.as_deref(), false)? != grant
            {
                return Err("跟踪状态已变更");
            }
            Ok(())
        };
        browse::with_guarded_worker(&app, proxy, &peer, check, false, |worker, path, owner| {
            if owner != user as u64 || path.to_str() != Some(&root) {
                return Err("账号或目录已改变");
            }
            let mut ticket = db.catalog_ticket(user, id).map_err(|_| "索引不可用")?;
            if ticket.epoch != epoch {
                return Err("目录已改变");
            }
            let mut bytes = 0;
            let mut fetch = |request| {
                permit.before_send(check)?;
                let data = browse::read(&app, worker, request).inspect_err(|_| permit.failed())?;
                bytes += serde_json::to_vec(&data).map_err(|_| "历史页无效")?.len() as u64;
                permit.success(bytes);
                permit.current(check)?;
                Ok(data)
            };
            let progress = db.catalog_progress(ticket).map_err(|_| "索引已变更")?;
            // A lone old page reaching ID 1 must not imply a complete group.
            let newest = if let Some(head) = progress.covered.first() {
                head.hi
            } else {
                let raw = fetch(Candidate::new(None)?.request(&peer))?;
                let Some((page, rows)) = intake::scanned_page(ticket, raw, None)? else {
                    return Ok(json!({"committed":false}));
                };
                let newest = page.scanned.hi;
                check()?;
                ticket = db
                    .catalog_commit_nearby(
                        ticket,
                        page,
                        rows,
                        (generation, revision, visit.clone()),
                    )
                    .map_err(|_| "收录失败或页面已过期")?;
                newest
            };
            let batch = seek(ticket, newest, from, to, fetch)?;
            permit.current(check)?;
            if let Some((page, rows)) = batch {
                permit.current(|| {
                    db.catalog_commit_nearby(
                        ticket,
                        page,
                        rows,
                        (generation, revision, visit.clone()),
                    )
                    .map_err(|_| "收录失败或页面已过期")
                })?;
                Ok(json!({"committed":true}))
            } else {
                Ok(json!({"committed":progress.covered.is_empty()}))
            }
        })
    })
    .await
    .map_err(|_| "日期定位异常")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seek_bounds_are_observed_not_requested() {
        let t = Ticket {
            account: 1,
            peer: -2,
            epoch: 1,
            revision: 0,
        };
        let mut probes = Vec::new();
        let (page,rows)=seek(t,1000,2110,2119,|q| {
            let before=q["page"]["cursor"].as_i64().unwrap();
            probes.push(before);
            let items=(1.max(before-32)..before).rev().map(|id|json!({"id":id,"date":id*10,"chat":{"id":"-2","protected":false},"protected":false,"media":{"id":format!("document:{id}"),"kind":"video","size":1,"mime":"video/mp4"}})).collect::<Vec<_>>();
            Ok(json!({"items":items,"next_cursor":null}))
        }).unwrap().unwrap();
        assert!(page.scanned.lo <= 211 && page.scanned.hi >= 211);
        assert_eq!(page.scanned.hi - page.scanned.lo, 31);
        assert_eq!(rows.len(), 32);
        assert!(probes.len() <= 10);
        println!(
            "FIXTURE A2 probe cursors={probes:?} committed bounds={:?}",
            page.scanned
        );
        assert!(
            seek(t, 1000, 0, 1, |_| Ok(
                json!({"items":[],"next_cursor":null})
            ))
            .unwrap()
            .is_none()
        );
        assert!(
            seek(t, 1000, 0, 1, |_| Ok(
                json!({"items":[{"id":1,"date":1,"chat":{"id":"-3"}}],"next_cursor":null})
            ))
            .is_err()
        );
    }
}

#[cfg(test)]
mod host_tests;
