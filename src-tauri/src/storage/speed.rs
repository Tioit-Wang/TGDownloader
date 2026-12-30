use super::Store;
use std::{
    collections::VecDeque,
    path::Path,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

pub(super) const WINDOW: Duration = Duration::from_secs(4);

#[derive(PartialEq, Eq)]
pub(crate) struct Scope {
    account: i64,
    root: String,
    pub(super) generation: i64,
    epoch: i64,
}

impl Store {
    // Capture before dispatch, not at completion. A-B-A root changes and
    // re-login with the same numeric id both invalidate old counters.
    pub(crate) fn traffic_scope(&self, account: i64, root: &str) -> Option<Arc<Scope>> {
        let canonical = Path::new(root)
            .canonicalize()
            .ok()?
            .into_os_string()
            .into_string()
            .ok()?;
        self.traffic_scope_at(account, root, &canonical)
    }

    pub(super) fn traffic_scope_at(
        &self,
        account: i64,
        root: &str,
        canonical: &str,
    ) -> Option<Arc<Scope>> {
        let root = root.to_owned();
        let canonical = canonical.to_owned();
        self.call(move |c| {
            let (generation, epoch) = c.prepare_cached(
                "SELECT generation,epoch FROM active_accounts a JOIN catalog_roots r ON a.id=r.account
                 CROSS JOIN login_generation WHERE a.id=?1 AND r.root=?2
                 AND (SELECT count(*) FROM active_accounts)=1
                 AND NOT EXISTS(SELECT 1 FROM workspace_roots WHERE account=?1 AND root<>?3)",
            )?.query_row(rusqlite::params![account, canonical, root], |r| Ok((r.get(0)?,r.get(1)?)))?;
            Ok(Arc::new(Scope { account, root, generation, epoch }))
        }).ok()
    }
}

#[derive(Default)]
struct Window(VecDeque<(Instant, u64)>);
impl Window {
    fn add(&mut self, now: Instant, bytes: u64) {
        while self
            .0
            .front()
            .is_some_and(|(at, _)| now.saturating_duration_since(*at) >= WINDOW)
        {
            self.0.pop_front();
        }
        if bytes > 0 {
            self.0.push_back((now, bytes));
        }
    }
    fn bps(&self, now: Instant) -> u64 {
        self.0
            .iter()
            .filter(|(at, _)| *at <= now && now.duration_since(*at) < WINDOW)
            .map(|(_, bytes)| *bytes)
            .fold(0, u64::saturating_add)
            / WINDOW.as_secs()
    }
}

// Owned only by the native player. Close, replacement, timeout and handoff
// all drop it without taking SESSION from a snapshot holding SHARED.
pub(crate) struct Video {
    scope: Arc<Scope>,
    payload: Mutex<Window>,
}
impl Video {
    pub(crate) fn received(&self, bytes: u64, now: Instant) {
        if let Ok(mut window) = self.payload.lock() {
            window.add(now, bytes);
        }
    }
}

#[derive(Default)]
pub(crate) struct Download {
    fetched: u64,
}
impl Download {
    // Per submitted request, not per file path or progress event. A terminal
    // receipt can fill a dropped progress frame without replaying its bytes.
    pub(crate) fn observe(
        &mut self,
        receipt: &serde_json::Value,
        now: Instant,
        window: &DownloadWindow,
    ) {
        if let Some(total) = receipt["fetchedBytes"]
            .as_u64()
            .filter(|n| *n > self.fetched)
        {
            if let Ok(mut samples) = window.payload.lock() {
                samples.add(now, total - self.fetched);
            }
            self.fetched = total;
        }
    }
}
pub(crate) struct DownloadWindow {
    scope: Option<Arc<Scope>>,
    payload: Mutex<Window>,
}

// Samples are ephemeral, scoped to one queue run, never persisted.
pub(crate) const MAX_FILES: usize = 4;
#[derive(Default)]
pub(crate) struct Speed {
    slots: Mutex<[Option<Sample>; MAX_FILES]>,
    player: Mutex<Weak<Video>>,
    downloads: Mutex<Option<Arc<DownloadWindow>>>,
}
struct Sample {
    user: i64,
    root: String,
    at: Instant,
    rate: u64,
}
impl Speed {
    pub(crate) fn video(&self, scope: Arc<Scope>) -> Arc<Video> {
        let video = Arc::new(Video {
            scope,
            payload: Mutex::default(),
        });
        if let Ok(mut slot) = self.player.lock() {
            *slot = Arc::downgrade(&video);
        }
        video
    }

    pub(crate) fn downloads(&self, scope: Option<Arc<Scope>>) -> Arc<DownloadWindow> {
        let mut slot = self.downloads.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = &*slot
            && existing.scope == scope
        {
            return existing.clone();
        }
        let window = Arc::new(DownloadWindow {
            scope,
            payload: Mutex::default(),
        });
        *slot = Some(window.clone());
        window
    }

    pub(super) fn rates(&self, scope: &Scope, now: Instant) -> (u64, Option<u64>) {
        let video = self
            .player
            .lock()
            .ok()
            .and_then(|v| v.upgrade())
            .filter(|v| v.scope.as_ref() == scope)
            .and_then(|v| v.payload.lock().ok().map(|w| w.bps(now)));
        let downloads = self.downloads.lock().ok().and_then(|v| v.clone());
        let download = match downloads {
            Some(d) if d.scope.as_deref() == Some(scope) => {
                d.payload.lock().map_or(0, |w| w.bps(now))
            }
            Some(_) => 0,
            None => self.current(scope.account, &scope.root),
        };
        (download, video)
    }
    pub(crate) fn report(&self, user: i64, root: &str, slot: usize, rate: u64) {
        if let Ok(mut samples) = self.slots.lock() {
            samples[slot] = (rate > 0).then(|| Sample {
                user,
                root: root.into(),
                at: Instant::now(),
                rate,
            });
        }
    }
    pub(crate) fn current(&self, user: i64, root: &str) -> u64 {
        self.slots
            .lock()
            .map(|samples| {
                samples
                    .iter()
                    .flatten()
                    .filter(|s| s.user == user && s.root == root && s.at.elapsed() < WINDOW)
                    .map(|s| s.rate)
                    .fold(0, u64::saturating_add)
            })
            .unwrap_or(0)
    }
}

#[test]
fn speed_is_scoped_and_expires() {
    let speed = Speed::default();
    speed.report(1, "root", 0, 1024);
    speed.report(1, "root", 1, 2048);
    assert_eq!(speed.current(1, "root"), 3072);
    speed.report(1, "root", 2, 4096);
    speed.report(1, "root", 3, 8192);
    assert_eq!(speed.current(1, "root"), 15_360);
    speed.report(1, "root", 2, 0);
    speed.report(1, "root", 3, 0);
    assert_eq!(speed.current(2, "root"), 0);
    assert_eq!(speed.current(1, "other"), 0);
    speed.report(1, "root", 1, 0);
    assert_eq!(speed.current(1, "root"), 1024);
    speed.slots.lock().unwrap()[0].as_mut().unwrap().at -= Duration::from_secs(5);
    assert_eq!(speed.current(1, "root"), 0);
}
