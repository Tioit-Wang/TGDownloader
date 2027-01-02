mod remote;
mod subscriptions;
#[cfg(test)]
pub(crate) fn stage_test(db: &Store, root: String) -> crate::storage::Result<usize> {
    subscriptions::stage(db, 1, root)
}
pub mod automatic;
pub use automatic::{start_dispatch, transfer_policy};
static RUN: Mutex<()> = Mutex::new(());
static WAITING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn manual_pending() -> bool {
    WAITING.load(std::sync::atomic::Ordering::SeqCst) != 0
}
use super::*;
use crate::storage::Store;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Instant,
};
use tauri::{Manager, ipc::Channel};

pub(super) struct Plan {
    pub(super) ticket: String,
    user: u64,
    root: PathBuf,
    proxy: String,
    pub(super) items: Vec<Option<Value>>,
    created: Instant,
}
impl Plan {
    pub(super) fn new(user: u64, root: PathBuf, proxy: String, preview: &Value) -> Result<Self> {
        let items = preview["rows"]
            .as_array()
            .ok_or("预览无效")?
            .iter()
            .map(|v| (v["path"].is_string() && v.get("reason").is_none()).then(|| v.clone()))
            .collect();
        Ok(Self {
            ticket: format!("{:016x}", getrandom::u64().map_err(|_| "预览生成失败")?),
            user,
            root,
            proxy,
            items,
            created: Instant::now(),
        })
    }
    pub(super) fn select(&self, indices: Option<Vec<usize>>) -> Result<Vec<Value>> {
        let Some(indices) = indices else {
            return Ok(self.items.iter().flatten().cloned().collect());
        };
        if indices.is_empty() {
            return Err("请选择要下载的媒体");
        }
        let mut picked = vec![false; self.items.len()];
        let mut order = Vec::with_capacity(indices.len());
        for index in indices {
            let slot = picked.get_mut(index).ok_or("所选序号超出预览范围")?;
            if std::mem::replace(slot, true) {
                return Err("所选序号重复");
            }
            order.push(index);
        }
        order.sort_unstable();
        order
            .into_iter()
            .map(|index| self.items[index].clone().ok_or("此媒体不可下载"))
            .collect()
    }
}
impl Plans {
    fn claim(&self, ticket: &str) -> Result<Plan> {
        let mut current = self.0.lock().map_err(|_| "预览状态异常")?;
        if !current
            .as_ref()
            .is_some_and(|p| p.ticket == ticket && p.created.elapsed() < Duration::from_secs(600))
        {
            return Err("预览已失效，请重新预览");
        }
        current.take().ok_or("预览不存在")
    }
}
pub(crate) fn verify(root: &Path, row: &Value, reply: &Value) -> Result<(String, String)> {
    // A terminal that merely found an existing output is not proof that this
    // task produced it. Receipt-backed reuse goes through reuse::lookup instead.
    if row.get("path_slot").is_some() && reply["skipped"] == true {
        return Err("目标文件存在，不会覆盖");
    }
    let expected = row["size"].as_u64().ok_or("预览大小无效")?;
    if reply["bytes"] != expected || reply["reused_bytes"].as_u64().is_none_or(|n| n > expected) {
        return Err("回执字节数异常");
    }
    let relative = Path::new(row["path"].as_str().ok_or("路径缺失")?);
    if relative
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err("文件路径越界");
    }
    let base = root.canonicalize().map_err(|_| "目录失效")?;
    let path = root
        .join(relative)
        .canonicalize()
        .map_err(|_| "下载文件缺失")?;
    if !path.starts_with(&base) || path == base || path != base.join(relative) {
        return Err("文件路径越界");
    }
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if !path.is_file() {
            return Err("文件路径或类型异常");
        }
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.read(true).open(&path).map_err(|_| "文件不可读")?;
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() == expected)
    {
        return Err("磁盘文件大小或 SHA-256 不匹配");
    }
    let mut hash = Sha256::new();
    let mut bytes = 0u64;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| "文件读取失败")?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        hash.update(&buf[..n]);
    }
    let digest = hash
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if bytes != expected || reply["sha256"].as_str() != Some(&digest) {
        return Err("磁盘文件大小或 SHA-256 不匹配");
    }
    Ok((path.to_str().ok_or("文件路径编码无效")?.to_owned(), digest))
}
#[cfg(test)]
fn record(db: &Store, user: u64, row: Value, receipt: Value) -> Result<()> {
    db.call(move|conn|{
 conn.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account,peer,message,media,path) DO UPDATE SET digest=excluded.digest,bytes=excluded.bytes,reused=excluded.reused,elapsed_ms=excluded.elapsed_ms,finished=unixepoch()",rusqlite::params![user as i64,row["peer"].as_str(),row["message_id"].as_i64(),row["media_id"].as_str(),receipt["file"].as_str(),row["size"].as_i64(),receipt["sha256"].as_str(),receipt["reused"].as_i64(),receipt["ms"].as_i64()])?;Ok(())
 }).map_err(|_|"文件已校验，但回执写入失败")
}
mod disk;
mod paths;
mod recovery;
use recovery::{Action, record_event};
pub mod remove;
mod reuse;
fn validate_source(worker: &mut Worker, row: &Value) -> Result<()> {
    let link = Link {
        peer: row["peer"].as_str().ok_or("来源缺失")?.into(),
        id: i32::try_from(row["message_id"].as_i64().ok_or("消息缺失")?).map_err(|_| "消息无效")?,
        single: true,
    };
    let source = resolve(worker, &link)?;
    let original = source.first().ok_or("消息不可用")?;
    paths::validate(row, original)
}
mod multiplex;
#[cfg(test)]
fn transfer(
    worker: &mut Worker,
    row: &Value,
    mut active: impl FnMut() -> Result<()>,
    mut notify: impl FnMut(Value),
) -> Result<Value> {
    multiplex::exchange(worker, &[row], |_| active(), |_, p| notify(p)).remove(0)
}
use crate::storage::queue::{Control, Stop};
use std::sync::{Arc, Mutex};
#[derive(Default)]
pub struct Queue(Mutex<Option<Arc<Store>>>);
pub(crate) fn context(app: &tauri::AppHandle) -> Result<(Arc<Store>, i64, String)> {
    let root = app.state::<crate::workspace::Workspace>().selected()?;
    let (db, user) = account_store(app)?;
    Ok((db, user, root.to_str().ok_or("媒体路径不可用")?.into()))
}
pub(super) fn account_store(app: &tauri::AppHandle) -> Result<(Arc<Store>, i64)> {
    let state = app.state::<Queue>();
    let mut slot = state.0.lock().map_err(|_| "下载任务锁异常")?;
    if slot.is_none() {
        let data = crate::workspace::data_dir(app)?;
        let db = Store::open(&data.join("tasks.db")).map_err(|_| "下载数据库不可用")?;
        let (user, _) = db.owner().map_err(|_| "账号不明确")?.ok_or("请先登录")?;
        let _lock = crate::profile::Profile::acquire(&data, std::num::NonZeroU64::MIN)
            .map_err(|_| "账号正在使用，请稍后刷新")?;
        db.recover_queue(user as i64)
            .map_err(|_| "恢复下载任务失败")?;
        let db = Arc::new(db);
        crate::notifications::start(&db, user as i64, app.config().identifier.clone());
        *slot = Some(db);
    }
    let db = slot.as_ref().ok_or("下载服务不可用")?.clone();
    let (user, _) = db.owner().map_err(|_| "账号不明确")?.ok_or("请先登录")?;
    Ok((db, user as i64))
}
#[tauri::command]
pub async fn download_preview(
    app: tauri::AppHandle,
    ticket: String,
    proxy: String,
    indices: Option<Vec<usize>>,
) -> Result<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = context(&app)?;
        let plan = app.state::<Plans>().claim(&ticket)?;
        if plan.user != user as u64 || plan.root != Path::new(&root) || plan.proxy != proxy {
            return Err("账号、代理或目录已改变，请重新预览");
        }
        let items = plan.select(indices)?;
        db.enqueue(user, root, items)
            .map_err(|_| "创建下载任务失败")
    })
    .await
    .map_err(|_| "创建下载任务异常")?
    .inspect(|&added| {
        if added > 0 {
            automatic::wake();
        }
    })
}
#[tauri::command]
pub async fn queue_action(
    app: tauri::AppHandle,
    action: String,
    ids: Vec<i64>,
    known_posters: Option<Vec<i64>>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = context(&app)?;
        let changed = if action != "list" {
            let op = match action.as_str() {
                "pause" => Control::Pause,
                "resume" => Control::Resume,
                "retry" => Control::Retry,
                "cancel" => Control::Cancel,
                "raise" => Control::Raise,
                _ => return Err("操作无效"),
            };
            db.control_many(user, root.clone(), ids, op)
                .map_err(|_| "批量修改失败")?
        } else {
            0
        };
        if action == "list" || action == "resume" {
            disk::recover(&db, user, &root, &crate::workspace::data_dir(&app)?)?;
        }
        if changed > 0 && matches!(action.as_str(), "resume" | "retry") {
            automatic::wake();
        }
        let rows = db
            .download_rows(user, root, known_posters.unwrap_or_default())
            .map_err(|_| "读取下载任务失败")?;
        Ok(json!({"rows":rows,"changed":changed}))
    })
    .await
    .map_err(|_| "下载服务异常")?
}
mod metrics;
fn message_url(row: &Value) -> Option<String> {
    let peer = row["peer"].as_str()?.parse::<i64>().ok()?;
    let channel = peer.checked_neg()?.checked_sub(1_000_000_000_000)?;
    let message = i32::try_from(row["message"].as_i64()?).ok()?;
    if !(1..1_000_000_000_000).contains(&channel) || message <= 0 {
        return None;
    }
    Some(format!("https://t.me/c/{channel}/{message}"))
}
#[tauri::command]
pub async fn open_message(app: tauri::AppHandle, id: i64) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = context(&app)?;
        let row = db.call(move |conn|Ok(conn.query_row("SELECT peer,message FROM tasks WHERE account=? AND root=? AND rowid=?",rusqlite::params![user,root,id],|r|Ok(json!({"peer":r.get::<_,i64>(0)?.to_string(),"message":r.get::<_,i64>(1)?})))?)).map_err(|_|"任务不存在")?;
        let url = message_url(&row)
            .ok_or("此来源不支持消息链接")?;
        crate::workspace::open_external(std::ffi::OsStr::new(&url))
            .map_err(|_| "无法打开原消息")?;
        Ok(())
    })
    .await
    .map_err(|_| "原消息线程异常")?
}
fn persist_wait(worker: &mut Worker, db: &Store, job: &crate::storage::queue::Job) -> Result<()> {
    db.platform_wait(job, wait_seconds(worker))
        .map_err(|_| "冷却记录写入失败")
}
pub(super) fn wait_seconds(worker: &mut Worker) -> u32 {
    query(worker, json!({"method":"status"}))
        .ok()
        .and_then(|s| s["cooldown_ms"].as_u64())
        .and_then(|ms| u32::try_from(ms.div_ceil(1000)).ok())
        .filter(|s| *s > 0)
        .inspect(|seconds| crate::diagnostics::mark("wait-engine", u64::from(*seconds), 0))
        .unwrap_or_else(|| {
            crate::diagnostics::mark("wait-fallback", 3600, 0);
            3600
        })
}
#[tauri::command]
pub async fn download_quota(app: tauri::AppHandle, settings: Option<[i64; 4]>) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user) = account_store(&app)?;
        db.quota(user, settings)
            .map_err(|_| "额度读写失败，请检查额度与时段")
    })
    .await
    .map_err(|_| "额度线程异常")?
}
#[tauri::command]
pub async fn volume_settings(app: tauri::AppHandle, reserve_gib: Option<u64>) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        use crate::storage::volume;
        let (db,_)=account_store(&app)?;
        let reserve=db.volume_reserve(reserve_gib)?;
        let status=app.state::<crate::workspace::Workspace>().selected().and_then(|root|{
            if !root.is_dir(){return Err(volume::LOST)}
            volume::status(&db,&root,0)
        });
        Ok(json!({"reserveGib":reserve/volume::GIB,"status":status.as_ref().ok(),"error":status.as_ref().err()}))
    }).await.map_err(|_|"磁盘设置线程异常")?
}
mod batch;
pub mod settings;
#[cfg(test)]
pub(crate) use batch::test_pair;
#[tauri::command]
pub async fn run_queue(
    files: usize,
    connections: u32,
    bps: u32,
    app: tauri::AppHandle,
    proxy: String,
    events: Channel<Value>,
) -> Result<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        if !(1..=crate::storage::speed::MAX_FILES).contains(&files) {
            return Err("并发文件数仅支持 1 至 4");
        }
        let expected = context(&app)?;
        WAITING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let run = RUN.lock();
        WAITING.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        let _run = run.map_err(|_| "下载服务不可用")?;
        let (db, user, directory) = context(&app)?;
        if expected.1!=user || expected.2!=directory {return Err("账号或目录已改变")}
        transfer_policy(files,connections,bps)?;
        if db.cooling(user).map_err(|_| "读取冷却状态失败")? {
            return Err("平台等待尚未结束，稍后自动继续下载");
        }
        let data = crate::workspace::data_dir(&app)?;
        let tuning = crate::profile::Tuning::new(connections, bps)?;
        let session = super::browse::QueueLease;
        let launch = || {
            let selected = app.state::<crate::workspace::Workspace>().selected()?;
            if selected != Path::new(&directory) {
                return Err("目录已改变");
            }
            session.connect(user as u64, &selected, &proxy, tuning, || {
                crate::workspace::connect_tuned(
                    data.clone(),
                    proxy.clone(),
                    selected.clone(),
                    tuning,
                )
            })
        };
        disk::preflight(&db, user, &directory, &data)?;
        let (mut worker, root, account) = recovery::connect(&data, launch, |n| {
            std::thread::sleep(Duration::from_secs(n.into()));
            if db.cooling(user).map_err(|_| "读取冷却状态失败")? {
                return Err("平台等待尚未结束");
            }
            Ok(())
        })?;
        if account != user as u64 || root != Path::new(&directory) {
            return Err("账号或目录已改变");
        }
        db.recover_queue(user).map_err(|_| "恢复中断任务失败")?;
        let mut completed = 0;
        let batch = batch::Batch {
            db: &db,
            root: &root,
            data: &data,
            user,
            events: &events,
        };
        loop {
            let outcome = match batch.run(&mut worker, files) {
                Ok(Some(o)) => o,
                Ok(None) => break,
                Err(e) => {
                    drop(worker);
                    db.recover_queue(user).map_err(|_| "恢复中断任务失败")?;
                    return Err(e);
                }
            };
            completed += outcome.completed;
            if let Some(e) = outcome.error {
                return Err(e);
            }
            if outcome.reconnect.is_empty() { continue; }
            let pending = || batch::pending_retry(&db,&outcome.reconnect);
            drop(worker);
            session.release();
            for elapsed in 0.. {
                let Some((job,delay)) = pending()? else { return Ok(completed); };
                if elapsed >= delay { break; }
                events
                    .send(json!({"at":job.id,"bytes":null,"total":job.row["size"],"seconds":delay-elapsed}))
                    .map_err(|_| "窗口已关闭")?;
                std::thread::sleep(Duration::from_secs(1));
            }
            if db.cooling(user).map_err(|_| "读取冷却状态失败")? {
                return Err("平台等待尚未结束");
            }
            disk::preflight(&db, user, &directory, &data)?;
            let (fresh, path, owner) = recovery::connect(&data, launch, |n| {
                for _ in 0..n {
                    std::thread::sleep(Duration::from_secs(1));
                    if pending()?.is_none() {
                        return Err("任务已停止");
                    }
                }
                if db.cooling(user).map_err(|_| "读取冷却状态失败")? {
                    return Err("平台等待尚未结束");
                }
                Ok(())
            })
            .inspect_err(|reason| {
                if *reason == NETWORK {
                    record_event(&data, Action::Exhausted)
                }
            })?;
            if owner != account || path != root {
                return Err("账号或目录已改变");
            }
            worker = fresh;
            record_event(&data, Action::Reconnected);
        }
        Ok(completed)
    })
    .await
    .map_err(|_| "下载线程异常")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn message_links_are_numeric_and_round_trip() {
        let row = json!({"peer":"-1000000000123","message":42});
        let url = message_url(&row).unwrap();
        assert_eq!(parse(&url).unwrap().peer, "-1000000000123");
        assert_eq!(parse(&url).unwrap().id, 42);
        for peer in ["-1", "0", "-9223372036854775808", "-1000000000001/4"] {
            assert!(message_url(&json!({"peer":peer,"message":1})).is_none());
        }
    }
    #[test]
    fn flood_terminal_uses_engine_deadline() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("tasks.db")).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        db.enqueue(42,"root".into(),vec![json!({"peer":"-7","message_id":1,"media_id":"photo:1","size":3,"path":"-7/1_photo_1.jpg"})]).unwrap();
        let job = db.claim_next(42, "root".into()).unwrap().unwrap();
        let mut w = crate::ipc::tests::open("flood").unwrap();
        assert_eq!(validate_source(&mut w, &job.row), Err(PLATFORM_WAIT));
        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        persist_wait(&mut w, &db, &job).unwrap();
        let rows = db.queue_rows(42, "root".into()).unwrap();
        assert_eq!(rows[0]["state"], "cooldown");
        assert!(rows[0]["available"].as_u64().unwrap() >= before + 7211);
        assert!(!db.active(&job).unwrap());
    }
    #[test]
    fn ticket_single_use_and_skip_exclusion() {
        let plans = Plans::default();
        let plan = Plan::new(
            1,
            PathBuf::new(),
            String::new(),
            &json!({"rows":[{"path":"ok"},{"reason":"protected"}]}),
        )
        .unwrap();
        let ticket = plan.ticket.clone();
        *plans.0.lock().unwrap() = Some(plan);
        assert!(plans.claim("wrong").is_err());
        let claimed = plans.claim(&ticket).unwrap();
        assert_eq!(claimed.items.len(), 2);
        assert_eq!(claimed.select(Some(vec![0])).unwrap().len(), 1);
        assert!(plans.claim(&ticket).is_err());
    }
    #[test]
    fn disk_hash_size_and_receipt_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("test.jpg");
        std::fs::write(&path, b"abc").unwrap();
        let row =
            json!({"path":"test.jpg","size":3,"peer":"-1","message_id":5,"media_id":"photo:77"});
        let reply = json!({"bytes":3,"reused_bytes":0,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
        let (file, digest) = verify(root, &row, &reply).unwrap();
        let dbpath = root.join("tasks.db");
        let db = Store::open(&dbpath).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        for _ in 0..2 {
            record(
                &db,
                1,
                row.clone(),
                json!({"file":file,"sha256":digest,"reused":0,"ms":42}),
            )
            .unwrap();
        }
        drop(db);
        let count: i64 = Store::open(&dbpath)
            .unwrap()
            .call(|db| {
                Ok(db.query_row(
                    "SELECT count(*) FROM receipts WHERE bytes=3 AND elapsed_ms=42",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(count, 1);
        for bad in ["xyz", "ab"] {
            std::fs::write(&path, bad).unwrap();
            assert!(verify(root, &row, &reply).is_err());
        }
    }
    #[cfg(unix)]
    #[test]
    fn verify_rejects_aliases_and_non_relative_receipts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let file = root.join("file.jpg");
        std::fs::write(&file, b"abc").unwrap();
        std::os::unix::fs::symlink(&file, root.join("alias.jpg")).unwrap();
        let reply = json!({"bytes":3,"reused_bytes":0,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
        for path in ["alias.jpg", file.to_str().unwrap(), "sub/../file.jpg"] {
            assert!(verify(root, &json!({"path":path,"size":3}), &reply).is_err());
        }
    }
    #[test]
    fn plan_indices_select_without_paths() {
        let plan = Plan::new(
            1,
            PathBuf::new(),
            String::new(),
            &json!({"rows":[
                {"path":"a","size":1},
                {"reason":"protected"},
                {"path":"b","size":2},
                {"path":"c","size":3}
            ]}),
        )
        .unwrap();
        assert_eq!(plan.select(None).unwrap().len(), 3);
        assert_eq!(plan.select(Some(vec![])).unwrap_err(), "请选择要下载的媒体");
        let picked = plan.select(Some(vec![3, 0])).unwrap();
        assert_eq!(
            picked
                .iter()
                .map(|row| row["path"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["a", "c"]
        );
        assert_eq!(plan.select(Some(vec![1])).unwrap_err(), "此媒体不可下载");
        assert_eq!(
            plan.select(Some(vec![4])).unwrap_err(),
            "所选序号超出预览范围"
        );
        assert_eq!(
            plan.select(Some(vec![usize::MAX])).unwrap_err(),
            "所选序号超出预览范围"
        );
        assert_eq!(plan.select(Some(vec![1, 1])).unwrap_err(), "所选序号重复");
    }
}
