//! A single bounded background batch relinquishes the lease to pending user
//! actions. No account connection is opened merely to check for pending work.
use super::*;
use crate::links::cadence;
use tauri::Emitter;
static POLICY: Mutex<(usize, u32, u32)> = Mutex::new((2, 4, 10_000_000));

#[tauri::command]
pub fn transfer_policy(files: usize, connections: u32, bps: u32) -> Result<()> {
    if !(1..=crate::storage::speed::MAX_FILES).contains(&files) {
        return Err("并发文件数无效");
    }
    crate::profile::Tuning::new(connections, bps)?;
    *POLICY.lock().map_err(|_| "传输设置不可用")? = (files, connections, bps);
    Ok(())
}

static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
pub(crate) fn wake() {
    WAKE.notify_one();
}

pub fn start_dispatch(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut delay = 3;
        while cadence::running() {
            tokio::select! {
                _ = WAKE.notified() => {},
                _ = tokio::time::sleep(Duration::from_secs(delay)) => {},
            }
            if !cadence::running() || manual_pending() {
                continue;
            }
            let a = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || tick(a)).await;
            delay = if matches!(result, Ok(Ok(()))) { 3 } else { 15 };
        }
    });
}
fn tick(app: tauri::AppHandle) -> Result<()> {
    let Ok(_run) = RUN.try_lock() else {
        return Ok(());
    };
    let (db, user, root) = context(&app)?;
    let data = crate::workspace::data_dir(&app)?;
    if db.cooling(user).map_err(|_| "冷却不可用")? {
        return Ok(());
    }
    disk::recover(&db, user, &root, &data)?;
    let subscriptions = cadence::subscription_allowed();
    if subscriptions {
        subscriptions::stage(&db, user, root.clone()).map_err(|_| "订阅待核验")?;
    }
    let port = pending(&db, user, root.clone(), subscriptions)?;
    dispatch(app, &db, user, root, data, subscriptions, port)
}

pub(super) fn pending(
    db: &Store,
    user: i64,
    dir: String,
    subscriptions: bool,
) -> Result<Option<(u16, i64)>> {
    db.call(move|c|Ok(c.query_row("SELECT coalesce((SELECT port FROM account_proxy WHERE account=?1),7890),generation FROM login_generation
        WHERE EXISTS(SELECT 1 FROM tasks t WHERE account=?1 AND root=?2 AND state IN ('waiting','cooldown')
        AND available<=unixepoch() AND user_blocked=0 AND space_blocked=0 AND write_authorized=1
        AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=t.account AND g.peer=t.peer AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
        AND relative IS NOT NULL AND ((origin<>'subscription' AND (origin<>'legacy' OR resume_space=1))
        OR (?3 AND origin='subscription' AND EXISTS(SELECT 1 FROM valid_candidates v WHERE v.cid=t.candidate_id AND v.account=t.account AND v.root=t.root AND v.peer=t.peer AND v.message=t.message AND v.source=t.media))))",
        rusqlite::params![user,dir,subscriptions],|r|Ok((r.get::<_,u16>(0)?,r.get::<_,i64>(1)?))).optional()?)).map_err(|_|"读取下载任务失败")
}

fn dispatch(
    app: tauri::AppHandle,
    db: &Store,
    user: i64,
    root: String,
    data: PathBuf,
    subscriptions: bool,
    port: Option<(u16, i64)>,
) -> Result<()> {
    let Some((port, generation)) = port else {
        return Ok(());
    };
    let proxy = format!("127.0.0.1:{port}");
    let (files, connections, bps) = *POLICY.lock().map_err(|_| "传输设置不可用")?;
    let tuning = crate::profile::Tuning::new(connections, bps)?;
    let session = crate::links::browse::QueueLease;
    disk::preflight(&db, user, &root, &data)?;
    if !cadence::running() || manual_pending() || subscriptions != cadence::subscription_allowed() {
        return Ok(());
    }
    let (mut worker, path, owner) =
        session.connect(user as u64, Path::new(&root), &proxy, tuning, || {
            crate::workspace::connect_tuned(
                data.clone(),
                proxy.clone(),
                PathBuf::from(&root),
                tuning,
            )
        })?;
    let (_, current, selected) = context(&app)?;
    if current != user
        || selected != root
        || owner != user as u64
        || path != Path::new(&root)
        || !cadence::running()
        || manual_pending()
    {
        return Err("下载环境已改变");
    }
    db.recover_queue(user).map_err(|_| "恢复下载失败")?;
    let events = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(raw) = body
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
        {
            let _=app.emit_to("main","automatic-progress",json!({"account":user.to_string(),"generation":generation,"root":root,
                "at":v["at"],"bytes":v["bytes"],"total":v["total"],"disk":v["disk"],"bps":v["bps"],"eta":v["eta"],
                "done":v["sha256"].is_string(),"sha256":v["sha256"],"file":v["file"],"ms":v["ms"],"reused":v["reused"]}));
        }
        Ok(())
    });
    let batch = batch::Batch {
        db: &db,
        root: &path,
        data: &data,
        user,
        events: &events,
    };
    match batch.automatic(&mut worker, files) {
        Ok(Some(outcome)) if outcome.completed > 0 => wake(),
        Ok(_) => {}
        Err(e) => {
            db.recover_queue(user).map_err(|_| "恢复下载失败")?;
            return Err(e);
        }
    }
    Ok(())
}
use rusqlite::OptionalExtension;
