//! Sync intent is independent of both discovery grants and the download queue.
use super::{
    Error, Result, Store,
    dispatch::{Dispatcher, SHARED},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};

pub(crate) mod activity;
pub use activity::*;
mod stats;
#[cfg(test)]
mod meter_tests;
#[cfg(test)]
mod tests;

pub(super) const SCHEMA: &str = "
CREATE TABLE sync_controls(
 account INTEGER PRIMARY KEY REFERENCES accounts(id), paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
 preferred INTEGER, FOREIGN KEY(account,preferred) REFERENCES tracked_groups(account,peer)
) STRICT;
CREATE TABLE sync_pauses(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, PRIMARY KEY(account,peer),
 FOREIGN KEY(account,peer) REFERENCES tracked_groups(account,peer)
) STRICT;
CREATE TRIGGER sync_untrack AFTER UPDATE OF removed_at ON tracked_groups WHEN NEW.removed_at IS NOT NULL BEGIN
 DELETE FROM sync_pauses WHERE account=NEW.account AND peer=NEW.peer;
 UPDATE sync_controls SET preferred=NULL WHERE account=NEW.account AND preferred=NEW.peer;
END;
CREATE VIEW sync_policy AS
 SELECT t.account,t.peer,coalesce(s.paused,0) AS globally_paused,p.peer IS NOT NULL AS paused,
 coalesce(s.preferred=t.peer,0) AS preferred,
 EXISTS(SELECT 1 FROM discovery_state d JOIN tracking_grants g USING(account,peer)
 WHERE d.account=t.account AND d.peer=t.peer AND d.index_paused=1 AND g.enabled=1 AND g.revision=d.grant_revision) AS index_paused
 FROM tracked_groups t LEFT JOIN sync_controls s USING(account) LEFT JOIN sync_pauses p USING(account,peer)
 WHERE t.removed_at IS NULL;";

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Snapshot,
    Pause,
    Resume,
    Prioritize,
    PauseAll,
    ResumeAll,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    account: String,
    generation: i64,
    sequence: u64,
    paused: bool,
    groups: Vec<stats::Group>,
    download_bps: u64,
    playback_bps: Option<u64>,
    background_bps: Option<u64>,
}

#[derive(Clone)]
struct Scope {
    account: i64,
    generation: i64,
    root: String,
    canonical: String,
}
impl Scope {
    fn check(&self, c: &Connection) -> Result<()> {
        let valid = c
            .prepare_cached(
                "SELECT 1 FROM active_accounts a JOIN catalog_roots r ON r.account=a.id
            WHERE a.id=? AND r.root=? AND (SELECT count(*) FROM active_accounts)=1
            AND (SELECT generation FROM login_generation)=?
            AND NOT EXISTS(SELECT 1 FROM workspace_roots WHERE account=a.id AND root<>?)",
            )?
            .exists(params![
                self.account,
                self.canonical,
                self.generation,
                self.root
            ])?;
        valid.then_some(()).ok_or(Error::WrongAccount)
    }
}

impl Store {
    pub(crate) fn sync_paused(&self, account: i64, peer: i64) -> Result<bool> {
        self.call(move |c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_controls WHERE account=?1 AND paused)
            OR EXISTS(SELECT 1 FROM sync_pauses WHERE account=?1 AND peer=?2)",
                params![account, peer],
                |r| r.get(0),
            )?)
        })
    }

    // Serialize the small mutation and lease cancellation with claim/commit.
    // Never hold the scheduler lock over the aggregate scans below.
    fn sync_control(
        &self,
        d: &mut Dispatcher,
        scope: &Scope,
        action: Action,
        peer: Option<i64>,
    ) -> Result<()> {
        let s = scope.clone();
        self.call(move |c| {
            let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            s.check(&tx)?;
            let account=s.account;
            match (action,peer) {
                (Action::PauseAll | Action::ResumeAll,None) => {
                    tx.execute("INSERT INTO sync_controls(account,paused) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET paused=excluded.paused",params![account,matches!(action,Action::PauseAll)])?;
                }
                (Action::Pause | Action::Resume | Action::Prioritize,Some(id)) => {
                    if !tx.prepare("SELECT 1 FROM tracked_groups WHERE account=? AND peer=? AND removed_at IS NULL")?.exists([account,id])? { return Err(Error::StalePage); }
                    let sql=match action {
                        Action::Pause=>"INSERT INTO sync_pauses VALUES(?,?) ON CONFLICT DO NOTHING",
                        Action::Resume=>"DELETE FROM sync_pauses WHERE account=? AND peer=?",
                        _=>"INSERT INTO sync_controls(account,preferred) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET preferred=excluded.preferred",
                    };
                    tx.execute(sql,[account,id])?;
                }
                _=>return Err(Error::StalePage),
            }
            tx.commit()?;
            Ok(())
        })?;
        if matches!(action, Action::Pause | Action::PauseAll)
            && d.matches_scope(scope.account, scope.generation)
        {
            d.pause_sync(peer);
        }
        Ok(())
    }

    fn sync_snapshot(&self, scope: &Scope) -> Result<Snapshot> {
        // One queue Store per profile; number in read order, not IPC return order.
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let s = scope.clone();
        self.call(move |c| {
            let tx = c.transaction()?;
            s.check(&tx)?;
            let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
            let paused = tx
                .prepare("SELECT 1 FROM sync_controls WHERE account=? AND paused")?
                .exists([s.account])?;
            let groups = stats::groups(&tx, &s)?;
            tx.commit()?;
            Ok(Snapshot {
                account: s.account.to_string(),
                generation: s.generation,
                sequence,
                paused,
                groups,
                download_bps: 0,
                playback_bps: None,
                background_bps: None,
            })
        })
    }
}

impl Snapshot {
    fn rates(&mut self, db: &Store, d: &Dispatcher, s: &Scope) {
        let scope = db
            .traffic_scope_at(s.account, &s.root, &s.canonical)
            .filter(|scope| scope.generation == s.generation);
        let now = Instant::now();
        (self.download_bps, self.playback_bps) = scope.as_deref().map_or((0, None), |scope| {
            let (download, video) = db.speed.rates(scope, now);
            // A local file or buffered playback can have a live player but no
            // network source. Heartbeats can establish activity, never bytes.
            let local = d.playing_in(scope, now);
            (download, video.or_else(|| local.then_some(0)))
        });
        self.background_bps = None;
        if scope.is_some() && d.matches_scope(s.account, s.generation) {
            let r = d.idle_rates(s.account, s.generation, now);
            self.background_bps = Some(
                r.history_rpc_bps
                    .saturating_add(r.dialogs_rpc_bps)
                    .saturating_add(r.cover_payload_bps),
            );
        }
    }
}

#[tauri::command]
pub async fn sync_center(
    app: tauri::AppHandle,
    account: String,
    root: String,
    generation: i64,
    action: Action,
    peer: Option<String>,
) -> std::result::Result<Snapshot, &'static str> {
    const STALE: &str = "同步范围已变更或不可用，请刷新后重试";
    tauri::async_runtime::spawn_blocking(move || {
        let (db, id, current) = crate::links::download::context(&app)?;
        if account != id.to_string() || current != root {
            return Err(STALE);
        }
        let canonical = Path::new(&current)
            .canonicalize()
            .map_err(|_| STALE)?
            .into_os_string()
            .into_string()
            .map_err(|_| STALE)?;
        let scope = Scope {
            account: id,
            generation,
            root,
            canonical,
        };
        let peer = peer
            .map(|p| {
                p.parse::<i64>()
                    .ok()
                    .filter(|v| *v < 0 && v.to_string() == p)
                    .ok_or(STALE)
            })
            .transpose()?;
        if matches!(action, Action::Snapshot) {
            if peer.is_some() {
                return Err(STALE);
            }
        } else {
            let mut d = SHARED.lock().map_err(|_| STALE)?;
            db.sync_control(&mut d, &scope, action, peer)
                .map_err(|_| STALE)?;
        }
        let mut view = db.sync_snapshot(&scope).map_err(|_| STALE)?;
        let d = SHARED.lock().map_err(|_| STALE)?;
        view.rates(&db, &d, &scope);
        Ok(view)
    })
    .await
    .map_err(|_| STALE)?
}
