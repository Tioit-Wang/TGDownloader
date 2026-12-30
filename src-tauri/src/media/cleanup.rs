//! Local desktop only: no renderer path, digest or estimate can authorize deletion.
use super::{
    Connection, OpenFlags, Path, Result, Store, Value, context, json, params, video::LocalPlayback,
};
use crate::links::download::remove::edges::{Edge, References};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tauri::Manager;
mod files;
mod plan;
mod scan;
#[cfg(test)]
mod tests;
pub(crate) use files::identity;
use plan::Plan;
use scan::{Batch, Member};
const STALE: &str = "账号、目录、文件或引用已变化，请重新查重并预览";
const INVALID: &str = "请选择同组保留项及要清理的其他记录，保留项不能同时清理";

#[derive(Clone, PartialEq)]
struct Scope {
    user: i64,
    root: String,
    canonical: String,
    login: i64,
    epoch: i64,
}
impl Scope {
    fn current(c: &Connection, user: i64, root: &str) -> Result<Self> {
        let canonical = Path::new(root)
            .canonicalize()
            .map_err(|_| STALE)?
            .into_os_string()
            .into_string()
            .map_err(|_| STALE)?;
        c.query_row("SELECT l.generation,r.epoch FROM active_accounts a JOIN catalog_roots r ON a.id=r.account CROSS JOIN login_generation l
            WHERE a.id=? AND r.root=? AND (SELECT count(*) FROM active_accounts)=1
            AND NOT EXISTS(SELECT 1 FROM workspace_roots w WHERE w.account=a.id AND w.root<>?)",params![user,canonical,root],|r|Ok(Self{user,root:root.into(),canonical:canonical.clone(),login:r.get(0)?,epoch:r.get(1)?})).map_err(|_|STALE)
    }
    fn check(&self, c: &Connection) -> Result<()> {
        if Self::current(c, self.user, &self.root)? != *self {
            return Err(STALE);
        }
        Ok(())
    }
}
fn connection(db: &Store, write: bool) -> Result<Connection> {
    let path = db
        .call(|c| {
            Ok(c.path()
                .ok_or(crate::storage::Error::UnsafeSqlite)?
                .to_owned())
        })
        .map_err(|_| STALE)?;
    if !write {
        return super::reader(Path::new(&path));
    }
    #[cfg(unix)]
    let path = crate::storage::unix::database(Path::new(&path), false).map_err(|_| STALE)?;
    let c = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| STALE)?;
    c.busy_timeout(Duration::from_secs(5)).map_err(|_| STALE)?;
    c.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")
        .map_err(|_| STALE)?;
    Ok(c)
}

struct Ticket<T> {
    key: String,
    created: Instant,
    store: Weak<Store>,
    data: Arc<T>,
}
struct Cache<T>(Mutex<VecDeque<Ticket<T>>>);
impl<T> Cache<T> {
    const fn new() -> Self {
        Self(Mutex::new(VecDeque::new()))
    }
    fn put(&self, db: &Arc<Store>, data: T) -> Result<String> {
        let mut bytes = [0; 24];
        getrandom::fill(&mut bytes).map_err(|_| STALE)?;
        let key = bytes.iter().map(|v| format!("{v:02x}")).collect::<String>();
        let mut queue = self.0.lock().map_err(|_| STALE)?;
        if queue.len() >= 8 {
            queue.pop_front();
        }
        queue.push_back(Ticket {
            key: key.clone(),
            created: Instant::now(),
            store: Arc::downgrade(db),
            data: Arc::new(data),
        });
        Ok(key)
    }
    fn get(&self, db: &Arc<Store>, key: &str, once: bool) -> Result<Arc<T>> {
        let mut queue = self.0.lock().map_err(|_| STALE)?;
        queue.retain(|v| {
            v.created.elapsed() < Duration::from_secs(if once { 300 } else { 1800 })
                && v.store.strong_count() > 0
        });
        let index = queue
            .iter()
            .position(|v| v.key == key && v.store.ptr_eq(&Arc::downgrade(db)))
            .ok_or(STALE)?;
        if once {
            Ok(queue.remove(index).ok_or(STALE)?.data)
        } else {
            Ok(queue[index].data.clone())
        }
    }
}
static BATCHES: Cache<Batch> = Cache::new();
static PLANS: Cache<Plan> = Cache::new();
fn workspace(app: &tauri::AppHandle, key: &str) -> Result<(Arc<Store>, i64, String)> {
    let (db, user, root) = context(app)?;
    if serde_json::to_string(&(user.to_string(), &root))
        .ok()
        .as_deref()
        != Some(key)
    {
        return Err(STALE);
    }
    Ok((db, user, root))
}
fn matches(app: &tauri::AppHandle, key: &str, store: &Arc<Store>, scope: &Scope) -> Result<()> {
    let (db, user, root) = workspace(app, key)?;
    if user != scope.user || root != scope.root || !Arc::ptr_eq(&db, store) {
        return Err(STALE);
    }
    Ok(())
}
#[tauri::command]
pub async fn media_duplicate_scan(
    app: tauri::AppHandle,
    workspace_scope: String,
    range: Value,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = workspace(&app, &workspace_scope)?;
        let mut c = connection(&db, false)?;
        let scope = Scope::current(&c, user, &root)?;
        let (batch, mut answer) = scan::run(&mut c, &scope, &range, &app.state::<LocalPlayback>())?;
        matches(&app, &workspace_scope, &db, &scope)?;
        scope.check(&c)?;
        answer["batch"] = json!(BATCHES.put(&db, batch)?);
        Ok(answer)
    })
    .await
    .map_err(|_| STALE)?
}
#[tauri::command]
pub async fn media_cleanup_preview(
    app: tauri::AppHandle,
    workspace_scope: String,
    batch: String,
    choices: Value,
    mode: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, _, _) = workspace(&app, &workspace_scope)?;
        let batch = BATCHES.get(&db, &batch, false)?;
        matches(&app, &workspace_scope, &db, &batch.scope)?;
        let mut c = connection(&db, false)?;
        let tx = c.transaction().map_err(|_| STALE)?;
        let plan = plan::preview(&tx, &batch, &choices, &mode)?;
        let mut answer = plan.summary();
        matches(&app, &workspace_scope, &db, &batch.scope)?;
        answer["snapshot"] = json!(PLANS.put(&db, plan)?);
        Ok(answer)
    })
    .await
    .map_err(|_| STALE)?
}
#[tauri::command]
pub async fn media_cleanup_confirm(
    app: tauri::AppHandle,
    workspace_scope: String,
    snapshot: String,
    mode: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, _, _) = workspace(&app, &workspace_scope)?;
        let plan = PLANS.get(&db, &snapshot, true)?;
        matches(&app, &workspace_scope, &db, &plan.scope)?;
        if mode != plan.mode {
            return Err(STALE);
        }
        let _guard = crate::links::browse::standalone(|| {
            crate::profile::Profile::acquire(
                &crate::workspace::data_dir(&app)?,
                std::num::NonZeroU64::MIN,
            )
            .map_err(|_| "账号正被使用，请稍后重新预览")
        })?;
        matches(&app, &workspace_scope, &db, &plan.scope)?;
        plan.execute(&mut connection(&db, true)?, files::remove)
    })
    .await
    .map_err(|_| STALE)?
}
