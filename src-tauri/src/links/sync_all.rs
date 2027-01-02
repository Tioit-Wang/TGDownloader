//! Explicit P4 backfill. The last job is retained only until the next start.
use super::{Result, browse, download, history::Candidate, idle, intake};
use crate::storage::{
    Store,
    dispatch::{self, Work},
    volume,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

#[cfg(test)]
mod tests;

const STALE: &str = "同步请求已失效";
const RESERVE: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Start,
    Status,
    Cancel,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    account: String,
    root: String,
    peer: String,
    proxy: String,
    action: Action,
    token: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Running,
    Complete,
    Cooling,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    token: String,
    state: State,
    pages: u64,
    rows: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Default)]
struct Jobs(Mutex<Option<(Request, Status)>>);
static JOBS: Jobs = Jobs(Mutex::new(None));

impl Jobs {
    fn start(&self, req: &Request) -> Result<Status> {
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| "无法创建同步标识")?;
        let token = u128::from_le_bytes(random);
        let mut slot = self.0.lock().map_err(|_| STALE)?;
        if slot
            .as_ref()
            .is_some_and(|(_, s)| s.state == State::Running)
        {
            return Err("已有同步任务正在运行");
        }
        let status = Status {
            token: format!("{token:032x}"),
            state: State::Running,
            pages: 0,
            rows: 0,
            reason: None,
        };
        *slot = Some((req.clone(), status.clone()));
        Ok(status)
    }

    fn control(&self, req: &Request) -> Result<Status> {
        let mut slot = self.0.lock().map_err(|_| STALE)?;
        let (owner, status) = slot.as_mut().ok_or(STALE)?;
        if req.token.as_ref() != Some(&status.token)
            || req.account != owner.account
            || req.peer != owner.peer
            || req.root != owner.root
            || req.proxy != owner.proxy
        {
            return Err(STALE);
        }
        if matches!(req.action, Action::Cancel) && status.state == State::Running {
            status.state = State::Cancelled;
        }
        Ok(status.clone())
    }

    // Only the final local transaction and its counters serialize with cancellation.
    fn running<T>(&self, token: &str, f: impl FnOnce(&mut Status) -> Result<T>) -> Result<T> {
        let mut slot = self.0.lock().map_err(|_| STALE)?;
        let (_, s) = slot
            .as_mut()
            .filter(|(_, s)| s.token == token && s.state == State::Running)
            .ok_or(STALE)?;
        f(s)
    }

    fn stop(&self, token: &str, reason: &'static str, cooling: bool) {
        let _ = self.running(token, |s| {
            s.state = if cooling {
                State::Cooling
            } else {
                State::Failed
            };
            s.reason = Some(reason);
            Ok(())
        });
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Fence {
    generation: i64,
    revision: i64,
    epoch: i64,
}
impl Fence {
    fn read(db: &Store, account: i64, peer: i64) -> Result<Self> {
        db.call(move |c| Ok(c.query_row(
            "SELECT generation,revision,epoch FROM tracked_groups JOIN catalog_roots USING(account)
             CROSS JOIN login_generation WHERE account=? AND peer=? AND permission='allowed' AND removed_at IS NULL",
            [account,peer], |r| Ok(Self { generation:r.get(0)?, revision:r.get(1)?, epoch:r.get(2)? }))?))
            .map_err(|_| "群已移除或失去权限")
    }

    // Dedicated connection only. Ticket checks root epoch and catalog revision;
    // this guard checks the independent tracking/login clocks inside the same write.
    fn install(self, db: &Store, account: i64, peer: i64, port: u16) -> Result<()> {
        let Self {
            generation,
            revision,
            ..
        } = self;
        let default = crate::proxy::endpoint("")?.port();
        db.call(move |c| {
            c.execute_batch(&format!("CREATE TEMP TRIGGER sync_grant BEFORE UPDATE OF revision ON main.catalog_groups
                WHEN NOT EXISTS(SELECT 1 FROM tracked_groups t CROSS JOIN login_generation
                LEFT JOIN account_proxy p ON p.account=t.account
                WHERE t.account={account} AND t.peer={peer} AND generation={generation} AND t.revision={revision}
                AND removed_at IS NULL AND permission='allowed' AND coalesce(p.port,{default})={port}
                AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account={account} AND until_time>unixepoch()))
                BEGIN SELECT RAISE(ABORT,'stale sync'); END;"))?;
            Ok(())
        }).map_err(|_| "无法保护同步事务")
    }
}

struct Job<'a> {
    jobs: &'a Jobs,
    token: &'a str,
    db: &'a Store,
    account: i64,
    peer: i64,
    fence: Fence,
    canonical: PathBuf,
    port: u16,
    check: &'a (dyn Fn() -> Result<()> + Sync),
}
impl Job<'_> {
    fn live(&self) -> Result<()> {
        (self.check)()?;
        idle::check_context(
            self.db,
            self.account,
            self.fence.generation,
            self.port,
            &self.canonical,
        )?;
        if self
            .db
            .sync_paused(self.account, self.peer)
            .map_err(|_| STALE)?
        {
            return Err("同步中心已暂停");
        }
        if self.fence != Fence::read(self.db, self.account, self.peer)? {
            return Err(STALE);
        }
        if self.db.cooling(self.account).map_err(|_| STALE)? {
            return Err("平台等待尚未结束");
        }
        self.jobs.running(self.token, |_| Ok(()))
    }

    fn page(&self, fetch: impl FnOnce(Value) -> Result<Value>) -> Result<Option<u64>> {
        self.live()?;
        let ticket = self
            .db
            .catalog_ticket(self.account, self.peer)
            .map_err(|_| STALE)?;
        if ticket.epoch != self.fence.epoch {
            return Err(STALE);
        }
        let progress = self.db.catalog_progress(ticket).map_err(|_| STALE)?;
        if progress.next.is_none() && !progress.covered.is_empty() {
            self.live()?;
            return self.jobs.running(self.token, |s| {
                s.state = State::Complete;
                Ok(None)
            });
        }
        let before = progress
            .next
            .map(|n| n.checked_add(1).ok_or("历史游标溢出"))
            .transpose()?;
        let request = Candidate::new(before)?.request(&self.peer.to_string());
        self.live()?;
        let raw = fetch(request)?;
        let bytes = serde_json::to_vec(&raw).map_err(|_| "历史页无效")?.len() as u64;
        let (page, rows) =
            intake::scanned_page(ticket, raw, before)?.ok_or("历史页缺少扫描边界")?;
        let count = rows.len() as u64;
        self.live()?;
        self.jobs.running(self.token, |s| {
            let next = self
                .db
                .catalog_commit_preview(ticket, page, rows)
                .map_err(|_| "同步页已失效或写入失败")?;
            s.pages += 1;
            s.rows += count;
            if self
                .db
                .catalog_progress(next)
                .map_err(|_| STALE)?
                .next
                .is_none()
            {
                s.state = State::Complete;
            }
            Ok(Some(bytes))
        })
    }

    fn run(&self, app: &tauri::AppHandle, req: &Request) -> Result<()> {
        while self.jobs.running(self.token, |_| Ok(())).is_ok() {
            let mut permit = dispatch::direct(self.peer, Work::SyncAll)?;
            let result = self.page(|message| {
                browse::with_worker(app, req.proxy.clone(), &req.peer, |worker, path, owner| {
                    if owner != self.account as u64 || path.to_str() != Some(&req.root) {
                        return Err(STALE);
                    }
                    self.live()?;
                    browse::read(app, worker, message)
                })
            });
            match result {
                Ok(Some(bytes)) => permit.success(bytes),
                Ok(None) => break,
                Err(reason) => {
                    if self.jobs.running(self.token, |_| Ok(())).is_ok() {
                        permit.failed();
                    }
                    return Err(reason);
                }
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn sync_all(app: tauri::AppHandle, request: Request) -> Result<Status> {
    tauri::async_runtime::spawn_blocking(move || {
        if !matches!(request.action, Action::Start) {
            return JOBS.control(&request);
        }
        super::group_id(&request.peer)?;
        let peer = request.peer.parse().map_err(|_| STALE)?;
        let (shared, account, root) = download::context(&app)?;
        if account.to_string() != request.account || root != request.root {
            return Err(STALE);
        }
        let port = crate::proxy::endpoint(&request.proxy)?.port();
        let canonical = Path::new(&root).canonicalize().map_err(|_| volume::LOST)?;
        let fence = Fence::read(&shared, account, peer)?;
        idle::check_context(&shared, account, fence.generation, port, &canonical)?;
        let path = crate::workspace::data_dir(&app)?.join("tasks.db");
        let status = JOBS.start(&request)?;
        let token = status.token.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let run = || {
                let db = Store::open(&path).map_err(|_| "同步数据库不可用")?;
                let (disk, _) = volume::Lease::acquire(&db, &path, RESERVE)?;
                fence.install(&db, account, peer, port)?;
                let check = || {
                    let (_, owner, selected) = download::context(&app)?;
                    if owner != account
                        || selected != root
                        || Path::new(&root).canonicalize().ok().as_ref() != Some(&canonical)
                    {
                        return Err(STALE);
                    }
                    disk.check(&db, RESERVE)?;
                    Ok(())
                };
                Job {
                    jobs: &JOBS,
                    token: &token,
                    db: &db,
                    account,
                    peer,
                    fence,
                    canonical: canonical.clone(),
                    port,
                    check: &check,
                }
                .run(&app, &request)
            };
            if let Err(reason) = run() {
                JOBS.stop(&token, reason, shared.cooling(account).unwrap_or(false));
            }
        });
        Ok(status)
    })
    .await
    .map_err(|_| "同步线程异常")?
}
