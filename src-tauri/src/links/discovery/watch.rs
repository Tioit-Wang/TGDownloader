//! Passive engine updates can wake the page scanner, never grant access or
//! advance its watermark. No timer here initiates a Telegram history request.
use super::*;
use crate::links::{browse, download};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Clone, PartialEq, Eq)]
struct Watch {
    owner: i64,
    generation: i64,
    token: String,
}
impl Watch {
    fn release(&self) {
        browse::release_hints(self.owner as u64, self.generation, &self.token);
    }
}
const TTL: Duration = Duration::from_secs(15);
#[derive(Default)]
struct Registry {
    active: Option<(Watch, Instant)>,
    retired: VecDeque<Watch>,
}
static WATCH: Mutex<Registry> = Mutex::new(Registry {
    active: None,
    retired: VecDeque::new(),
});
impl Registry {
    fn current(&self, key: &Watch) -> bool {
        self.active.as_ref().is_some_and(|(k, _)| k == key)
    }
    fn stop(&mut self, key: &Watch) {
        if self.current(key) {
            self.active = None;
        }
        if !self.retired.contains(key) {
            if self.retired.len() >= 128 {
                self.retired.pop_front();
            }
            self.retired.push_back(key.clone());
        }
    }
    fn renew(&mut self, key: &Watch, now: Instant) -> Result<(bool, Option<Watch>)> {
        if self.retired.contains(key) {
            return Err(STALE);
        }
        let start = self.active.is_none();
        let old = if self.current(key) {
            None
        } else {
            self.active.take().map(|(k, _)| k)
        };
        if let Some(prev) = &old {
            self.stop(prev);
        }
        self.active = Some((key.clone(), now + TTL));
        Ok((start, old))
    }
    fn expire(&mut self, now: Instant) -> Option<Watch> {
        if self.active.as_ref().is_some_and(|(_, until)| now >= *until) {
            return self.active.take().map(|x| x.0);
        }
        None
    }
}
// One timer per active run, not one per two-second heartbeat. A webview
// reload or renderer crash cannot leave the profile pinned indefinitely.
fn expire_later() {
    tauri::async_runtime::spawn(async {
        loop {
            let delay = {
                let Ok(mut r) = WATCH.lock() else { return };
                let now = Instant::now();
                if let Some(old) = r.expire(now) {
                    drop(r);
                    tauri::async_runtime::spawn_blocking(move || old.release());
                    return;
                }
                let Some((_, until)) = &r.active else { return };
                until.saturating_duration_since(now)
            };
            tokio::time::sleep(delay).await;
        }
    });
}

pub fn stop_all() {
    // Do not retire the UI token here: the same path or proxy can be selected
    // again. A still-mounted scheduler must be able to renew after revalidation.
    let old = WATCH.lock().ok().and_then(|mut r| r.active.take());
    if let Some((key, _)) = old {
        key.release();
    }
}

// Only compare membership revisions, not the cursor: a concurrent page may
// legitimately move the cursor while a notification is being drained.
#[derive(PartialEq, Eq, Debug)]
pub(crate) struct Scope {
    epoch: i64,
    peers: BTreeMap<i64, (i64, i64, i64)>,
}
pub(crate) fn eligible(
    db: &Store,
    account: i64,
    generation: i64,
    root: &Path,
    port: u16,
) -> Result<Scope> {
    let root = root.canonicalize().map_err(|_| STALE)?;
    let default = crate::proxy::endpoint("")?.port();
    db.call(move |c| {
        let tx=c.transaction()?;
        let epoch=tx.query_row("SELECT r.epoch FROM catalog_roots r JOIN active_accounts a ON a.id=r.account CROSS JOIN login_generation l LEFT JOIN account_proxy p ON p.account=r.account
        WHERE r.account=? AND r.root=? AND l.generation=? AND coalesce(p.port,?)=? AND (SELECT count(*) FROM active_accounts)=1
        AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=r.account AND until_time>unixepoch())",
        rusqlite::params![account,root.to_str(),generation,default,port],|r|r.get(0))?;
        let mut q=tx.prepare("SELECT t.peer,t.revision,g.revision,d.revision FROM tracked_groups t JOIN tracking_grants g USING(account,peer)
            JOIN discovery_state d USING(account,peer) JOIN tracking_grant_scope s USING(account,peer) JOIN catalog_roots r USING(account)
            WHERE t.account=? AND t.removed_at IS NULL AND t.permission='allowed' AND g.enabled=1 AND g.revision=d.grant_revision
              AND json_type(t.dialog,'$.protected') IN ('false','true') AND json_extract(t.dialog,'$.id')=CAST(t.peer AS TEXT)
              AND d.pause_head IS NULL AND r.root=s.root AND d.watermark>=s.baseline")?;
        let peers=q.query_map([account],|r|Ok((r.get(0)?,(r.get(1)?,r.get(2)?,r.get(3)?))))?.collect::<rusqlite::Result<_>>()?;
        Ok(Scope{epoch,peers})
    }).map_err(|_|STALE)
}
impl Scope {
    pub(crate) fn filter(&self, data: Value) -> Result<Vec<String>> {
        let rows = data.as_array().filter(|v| v.len() <= 512).ok_or(STALE)?;
        let mut peers = BTreeSet::new();
        for row in rows {
            let raw = row.as_str().ok_or(STALE)?;
            crate::links::group_id(raw)?;
            if self
                .peers
                .contains_key(&raw.parse::<i64>().map_err(|_| STALE)?)
            {
                peers.insert(raw.to_owned());
            }
        }
        Ok(peers.into_iter().collect())
    }
}
fn drain(app: &AppHandle, key: &Watch, proxy: String) -> Result<Vec<String>> {
    let (db, owner, root) = download::context(app)?;
    if owner != key.owner {
        return Err(STALE);
    }
    let port = crate::proxy::endpoint(&proxy)?.port();
    let path = Path::new(&root);
    let scope = eligible(&db, owner, key.generation, path, port)?;
    if scope.peers.is_empty() {
        return Err(STALE);
    }
    let check = || {
        let (current, id, selected) = download::context(app)?;
        if !std::sync::Arc::ptr_eq(&current, &db) || owner != id || selected != root {
            return Err(STALE);
        }
        if !WATCH.lock().map_err(|_| STALE)?.current(key) {
            return Err(STALE);
        }
        if eligible(&db, owner, key.generation, path, port)? != scope {
            return Err(STALE);
        }
        Ok(())
    };
    let Some(_slot) = dispatch::try_direct(0, Work::Discovery)? else {
        return Ok(Vec::new());
    };
    browse::with_checked_desktop_worker(app, proxy.clone(), check, |worker, user| {
        if user != owner as u64 {
            return Err(STALE);
        }
        check()?;
        let data = crate::links::query(worker, json!({"method":"discovery_hints"}))?;
        let hints = scope.filter(data)?;
        check()?;
        let registry = WATCH.lock().map_err(|_| STALE)?;
        if !registry.current(key) {
            return Err(STALE);
        }
        browse::pin_hints(worker, user, path, &proxy, key.generation, &key.token)?;
        Ok(hints)
    })
}

#[tauri::command]
pub async fn discovery_hints(
    app: AppHandle,
    account: String,
    generation: i64,
    proxy: String,
    token: String,
    stop: bool,
) -> Result<Vec<String>> {
    let owner = account
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == account)
        .ok_or(STALE)?;
    if generation <= 0
        || token.len() != 36
        || !token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Err(STALE);
    }
    let key = Watch {
        owner,
        generation,
        token,
    };
    if stop {
        WATCH.lock().map_err(|_| STALE)?.stop(&key);
        tauri::async_runtime::spawn_blocking(move || key.release())
            .await
            .map_err(|_| STALE)?;
        return Ok(Vec::new());
    }
    let (start, old) = WATCH
        .lock()
        .map_err(|_| STALE)?
        .renew(&key, Instant::now())?;
    if start {
        expire_later();
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(prev) = old {
            prev.release();
        }
        let result = drain(&app, &key, proxy);
        if result.is_err() {
            key.release();
        }
        result
    })
    .await
    .map_err(|_| STALE)?
}

#[cfg(test)]
#[test]
fn retired_and_expired_watch_ownership() {
    let mut registry = Registry::default();
    let a = Watch {
        owner: 1,
        generation: 2,
        token: "a".into(),
    };
    let b = Watch {
        token: "b".into(),
        ..a.clone()
    };
    let t = Instant::now();
    assert!(registry.renew(&a, t).unwrap().0);
    assert!(!registry.renew(&a, t + Duration::from_secs(5)).unwrap().0);
    assert!(registry.expire(t + TTL).is_none());
    let (start, old) = registry.renew(&b, t + TTL).unwrap();
    assert!(!start && old.as_ref() == Some(&a));
    registry.stop(&a);
    assert!(registry.current(&b) && registry.renew(&a, t + TTL).is_err());
    assert!(registry.expire(t + 2 * TTL).as_ref() == Some(&b));
    assert!(!registry.current(&b));
    assert!(registry.renew(&b, t + 2 * TTL).unwrap().0);
    registry.stop(&b);
    assert!(registry.renew(&b, t + 2 * TTL).is_err());
    println!(
        "FIXTURE T4-S3 refresh extends TTL, replaced+stopped never revive; stale stop isolated; lost renderer releases pin"
    );
}
