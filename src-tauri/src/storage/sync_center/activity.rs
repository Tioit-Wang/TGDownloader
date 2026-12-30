//! Cooperative checkpoints. Never park on the Store thread or with a cache lock held.
use super::{Action, Scope};
use serde_json::{Value, json};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const STALE: &str = "后台活动已变更，请刷新后重试";
static JOBS: Mutex<Vec<Job>> = Mutex::new(Vec::new());
static CHANGE: Condvar = Condvar::new();
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
fn serial() -> u64 {
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

struct Job {
    id: String,
    account: i64,
    generation: i64,
    root: String,
    kind: &'static str,
    stage: &'static str,
    group: Option<String>,
    done: u64,
    total: Option<u64>,
    requested: bool,
    parked: bool,
}
#[cfg(test)]
thread_local! {pub(crate) static PAUSE_AT:std::cell::Cell<Option<u64>>=const {std::cell::Cell::new(None)};}
impl Job {
    fn matches(&self, scope: &Scope) -> bool {
        self.account == scope.account
            && self.generation == scope.generation
            && self.root == scope.root
    }
}

pub(crate) struct Work(String);
impl Work {
    pub(crate) fn start(
        account: i64,
        generation: i64,
        root: &str,
        stage: &'static str,
        group: Option<String>,
        bytes: Option<u64>,
    ) -> Self {
        let kind = if bytes.is_some() {
            "migration"
        } else {
            "dedup"
        };
        let id = format!("{kind}-{}", serial());
        let mut jobs = JOBS.lock().unwrap();
        let requested = jobs.iter().any(|j| {
            j.account == account
                && j.generation == generation
                && j.root == root
                && j.kind == kind
                && j.requested
        });
        jobs.push(Job {
            id: id.clone(),
            account,
            generation,
            root: root.into(),
            kind,
            stage,
            group,
            done: 0,
            total: bytes,
            requested,
            parked: false,
        });
        Self(id)
    }
    // Called only outside shared locks. While parked, periodically recheck the
    // caller's cancellation/context guard, including logout and root changes.
    pub(crate) fn checkpoint(
        &self,
        increment: u64,
        stage: &'static str,
        valid: impl Fn() -> bool,
    ) -> bool {
        let mut jobs = JOBS.lock().unwrap();
        let mut increment = increment;
        loop {
            let j = jobs.iter_mut().find(|j| j.id == self.0).unwrap();
            j.done += increment;
            #[cfg(test)]
            if PAUSE_AT.get() == Some(j.done) {
                PAUSE_AT.set(None);
                j.requested = true;
            }
            increment = 0;
            j.stage = stage;
            j.parked = j.requested;
            if !j.parked {
                return true;
            }
            CHANGE.notify_all();
            drop(jobs);
            if !valid() {
                return false;
            }
            jobs = JOBS.lock().unwrap();
            if jobs.iter().any(|j| j.id == self.0 && j.requested) {
                jobs = CHANGE
                    .wait_timeout(jobs, Duration::from_millis(300))
                    .unwrap()
                    .0;
            }
        }
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        JOBS.lock().unwrap().retain(|j| j.id != self.0);
        CHANGE.notify_all();
    }
}

fn feed(
    scope: &Scope,
    action: Action,
    kind: Option<&str>,
    id: Option<&str>,
) -> Result<Value, &'static str> {
    let mut jobs = JOBS.lock().map_err(|_| STALE)?;
    let category = |j: &Job| j.matches(scope) && Some(j.kind) == kind;
    let target = |j: &Job| category(j) && Some(j.id.as_str()) == id;
    match action {
        Action::Snapshot if kind.is_none() && id.is_none() => {}
        Action::Pause | Action::Resume if jobs.iter().any(target) => {
            let pause = matches!(action, Action::Pause);
            for j in jobs.iter_mut().filter(|j| category(j)) {
                j.requested = pause;
                if !pause {
                    j.parked = false;
                }
            }
            CHANGE.notify_all();
            while pause && jobs.iter().any(|j| category(j) && j.requested && !j.parked) {
                jobs = CHANGE.wait(jobs).map_err(|_| STALE)?;
            }
            if !jobs.iter().any(|j| target(j) && j.requested == pause) {
                return Err(STALE);
            }
        }
        _ => return Err(STALE),
    }
    let entries:Vec<_> = jobs.iter().filter(|j|j.matches(scope)).map(|j| {
        let (label,unit) = if j.kind=="migration" {("预览缓存迁移","byte")} else {("查重扫描","file")};
        let reasons = if j.parked {json!([{"kind":"manual","text":"手动暂停"}])} else {json!([])};
        json!({"id":j.id,"kind":j.kind,"label":label,"unit":unit,"stage":j.stage,"group":j.group,
            "done":j.done,"total":j.total,"paused":j.parked,"reasons":reasons,
            "allowed":[if j.requested {"resume"} else {"pause"}]})
    }).collect();
    Ok(
        json!({"account":scope.account.to_string(),"generation":scope.generation,"sequence":serial(),
        "sampledAt":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,"entries":entries}),
    )
}

#[tauri::command]
pub async fn background_activity(
    app: tauri::AppHandle,
    account: String,
    root: String,
    generation: i64,
    action: Action,
    kind: Option<String>,
    id: Option<String>,
) -> Result<Value, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, selected) = crate::links::download::context(&app)?;
        if account != user.to_string() || root != selected {
            return Err(STALE);
        }
        let canonical = std::path::Path::new(&root)
            .canonicalize()
            .map_err(|_| STALE)?
            .into_os_string()
            .into_string()
            .map_err(|_| STALE)?;
        let scope = Scope {
            account: user,
            generation,
            root,
            canonical,
        };
        let check = || {
            let s = scope.clone();
            db.call(move |c| s.check(c)).map_err(|_| STALE)
        };
        check()?;
        let answer = feed(&scope, action, kind.as_deref(), id.as_deref())?;
        if !matches!(action, Action::Snapshot) {
            check()?;
        }
        Ok(answer)
    })
    .await
    .map_err(|_| STALE)?
}

#[cfg(test)]
pub(crate) fn test_control(root: &str, kind: &str, action: Action) -> Value {
    let (scope, id) = {
        let ready = |j: &Job| j.root == root && j.kind == kind && j.parked;
        let (jobs, _) = CHANGE
            .wait_timeout_while(JOBS.lock().unwrap(), Duration::from_secs(10), |jobs| {
                !jobs.iter().any(ready)
            })
            .unwrap();
        let j = jobs.iter().find(|j| ready(j)).unwrap();
        (
            Scope {
                account: j.account,
                generation: j.generation,
                root: j.root.clone(),
                canonical: String::new(),
            },
            j.id.clone(),
        )
    };
    feed(&scope, action, Some(kind), Some(&id)).unwrap()["entries"][0].clone()
}

#[test]
fn category_control_waits_for_workers_and_rejects_stale_ids() {
    let s = Scope {
        account: 77,
        generation: 3,
        root: "synthetic".into(),
        canonical: String::new(),
    };
    let a = Work::start(77, 3, &s.root, "扫描", None, None);
    let b = Work::start(77, 3, &s.root, "索引", None, None);
    let m = Work::start(77, 3, &s.root, "复制", None, Some(256));
    let old = Scope {
        generation: 2,
        ..s.clone()
    };
    assert!(feed(&old, Action::Pause, Some("dedup"), Some(&a.0)).is_err());
    assert!(feed(&s, Action::Pause, Some("migration"), Some(&a.0)).is_err());
    std::thread::scope(|threads| {
        let pause = threads.spawn(|| feed(&s, Action::Pause, Some("dedup"), Some(&a.0)).unwrap());
        let (guard, timeout) = CHANGE
            .wait_timeout_while(JOBS.lock().unwrap(), Duration::from_secs(5), |jobs| {
                !jobs.iter().any(|j| j.id == a.0 && j.requested)
            })
            .unwrap();
        drop(guard);
        assert!(!timeout.timed_out());
        assert!(!pause.is_finished());
        for worker in [&a, &b] {
            threads.spawn(move || worker.checkpoint(1, "核对", || true));
        }
        let snap = pause.join().unwrap();
        m.checkpoint(128, "复制", || true);
        let after = feed(&s, Action::Resume, Some("dedup"), Some(&b.0)).unwrap();
        assert_eq!(snap["entries"][0]["paused"], true);
        assert_eq!(snap["entries"][1]["paused"], true);
        assert_eq!(snap["entries"][2]["paused"], false);
        assert_eq!(after["entries"][2]["done"], 128);
        assert_eq!(after["entries"][0]["done"], 1);
        assert_eq!(after["entries"][1]["paused"], false);
    });
    let id = a.0.clone();
    drop(a);
    assert!(feed(&s, Action::Pause, Some("dedup"), Some(&id)).is_err());
}
