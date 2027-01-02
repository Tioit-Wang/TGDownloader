use crate::{
    ipc::{Failure, Kind, Worker},
    links::idle::meter::Receipt,
    login::executable,
    profile::Profile,
    storage::Store,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

type Result<T> = std::result::Result<T, &'static str>;
#[derive(Default)]
pub struct Workspace(Mutex<Option<PathBuf>>);
impl Workspace {
    pub(crate) fn selected(&self) -> Result<PathBuf> {
        self.0
            .lock()
            .map_err(|_| "目录状态异常")?
            .clone()
            .ok_or("请先选择媒体目录")
    }
}
pub fn isolated_dir() -> Result<Option<PathBuf>> {
    static ROOT: std::sync::OnceLock<Result<Option<PathBuf>>> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        std::env::var_os("TGD_PROFILE_DIR")
            .map(|raw| prepare_dir(Path::new(&raw)))
            .transpose()
    })
    .clone()
}
fn prepare_dir(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("TGD_PROFILE_DIR 必须是绝对目录");
    }
    #[cfg(unix)]
    {
        crate::storage::unix::directory(path, true)
            .map_err(|_| "应用目录不可用，请检查所有者和私有目录权限 (0700)")
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path).map_err(|_| "隔离应用目录不可用")?;
        path.canonicalize().map_err(|_| "无法解析隔离应用目录")
    }
}
pub fn data_dir(app: &AppHandle) -> Result<PathBuf> {
    if let Some(path) = isolated_dir()? {
        #[cfg(unix)]
        return prepare_dir(&path);
        #[cfg(not(unix))]
        return Ok(path);
    }
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "本机目录不可用")?;
    // Tauri/WebKit may create this directory with 0755 before setup. Keep
    // credentials in a separate 0700 child instead of chmod'ing WebKit data.
    #[cfg(unix)]
    let path = prepare_dir(&path.join("private"))?;
    Ok(path)
}

/// Callers supply only checked absolute media paths or numeric Telegram URLs.
pub(crate) fn open_external(target: &std::ffi::OsStr) -> std::io::Result<()> {
    use std::process::Command;
    #[cfg(windows)]
    {
        let windows = std::env::var_os("SystemRoot").ok_or(std::io::ErrorKind::NotFound)?;
        Command::new(PathBuf::from(windows).join("explorer.exe"))
            .arg(target)
            .spawn()?;
    }
    #[cfg(unix)]
    {
        #[cfg(target_os = "macos")]
        let opener = "/usr/bin/open";
        #[cfg(not(target_os = "macos"))]
        let opener = "/usr/bin/xdg-open";
        // Reap the helper and surface desktop launch failures. No shell parsing.
        if !Command::new(opener).arg(target).status()?.success() {
            return Err(std::io::Error::other("desktop opener failed"));
        }
    }
    Ok(())
}
fn owner(data: &Path) -> Result<Option<(u64, String)>> {
    let path = data.join("tasks.db");
    if !path.try_exists().map_err(|_| "无法访问账号数据库")? {
        return Ok(None);
    }
    Store::open(&path)
        .map_err(|_| "数据库不可用")?
        .owner()
        .map_err(|_| "无法确定当前账号，停止连接")
}
#[tauri::command]
pub async fn local_owner(app: AppHandle) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(owner(&data_dir(&app)?)?.map(|(id, _)| id.to_string()))
    })
    .await
    .map_err(|_| "读取本机授权失败")?
}
pub(crate) fn inspect(root: &Path, data: &Path) -> Result<u64> {
    #[cfg(unix)]
    if !root.is_absolute() || root.to_str().is_none() {
        return Err("媒体目录必须是有效的绝对路径");
    }
    let path = root.canonicalize().map_err(|_| "媒体目录不存在")?;
    let app = data.canonicalize().map_err(|_| "应用目录无法访问")?;
    if !path.is_dir() || path.starts_with(&app) || app.starts_with(&path) {
        return Err("请选择与应用数据分开的媒体目录");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Catch bind mounts and case aliases on case-insensitive volumes.
        let identity = |p: &Path| {
            p.metadata()
                .map(|m| (m.dev(), m.ino()))
                .map_err(|_| "无法检查目录边界")
        };
        for (child, parent) in [(&path, &app), (&app, &path)] {
            let id = identity(parent)?;
            for ancestor in child.ancestors() {
                if identity(ancestor)? == id {
                    return Err("请选择与应用数据分开的媒体目录");
                }
            }
        }
    }
    let free = fs2::available_space(&path).map_err(|_| "无法读取磁盘余量")?;
    let probe = path.join(format!(
        ".tgd-{:016x}.tmp",
        getrandom::u64().map_err(|_| "无法创建检查文件")?
    ));
    let file = std::fs::File::create_new(&probe).map_err(|_| "所选目录不可写")?;
    drop(file);
    std::fs::remove_file(probe).map_err(|_| "检查文件无法清理")?;
    Ok(free)
}
#[tauri::command]
pub async fn pick_root(app: AppHandle, restore: Option<bool>) -> Result<Option<Value>> {
    tauri::async_runtime::spawn_blocking(move || {
        use rusqlite::OptionalExtension;
        let data = data_dir(&app)?;
        let db = Store::open(&data.join("tasks.db")).map_err(|_| "数据库不可用")?;
        let (user, _) = db.owner().map_err(|_| "账号不明确")?.ok_or("请先登录")?;
        let user = i64::try_from(user).map_err(|_| "账号无效")?;
        let root = if restore == Some(true) {
            let saved = db
                .call(move |c| {
                    Ok(c.query_row(
                        "SELECT root FROM workspace_roots WHERE account=?",
                        [user],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?)
                })
                .map_err(|_| "读取媒体目录失败")?;
            let Some(path) = saved else { return Ok(None) };
            PathBuf::from(path)
        } else {
            let Some(folder) = app.dialog().file().blocking_pick_folder() else {
                return Ok(None);
            };
            folder.into_path().map_err(|_| "请选择本地目录")?
        };
        #[cfg(unix)]
        let root = {
            if !root.is_absolute() {
                return Err("媒体目录必须是绝对路径");
            }
            let canonical = root.canonicalize().map_err(|_| "媒体目录不存在")?;
            if restore == Some(true) && canonical != root {
                return Err("媒体目录指向已改变，请重新选择");
            }
            canonical
        };
        let free = inspect(&root, &data)?;
        // Serialize catalog epoch changes with publication of the selected root.
        let workspace = app.state::<Workspace>();
        let mut selected = workspace.0.lock().map_err(|_| "目录状态异常")?;
        db.catalog_select_root(user, &root)
            .map_err(|_| "切换资源索引目录失败")?;
        if restore != Some(true) {
            let path = root.to_str().ok_or("目录无效")?.to_owned();
            db.call(move |c| {
                c.execute(
                    "INSERT OR REPLACE INTO workspace_roots VALUES(?,?)",
                    rusqlite::params![user, path],
                )?;
                Ok(())
            })
            .map_err(|_| "保存媒体目录失败")?;
        }
        let result = json!({"path":root,"free":free});
        *selected = Some(root);
        drop(selected);
        if restore != Some(true) {
            crate::links::browse::release_browse();
            crate::links::discovery::watch::stop_all();
        }
        Ok(Some(result))
    })
    .await
    .map_err(|_| "选择目录失败")?
}
pub(crate) const EXPIRED: &str = "Telegram 授权已失效，请重新登录";
pub(crate) fn expired(code: &str) -> bool {
    matches!(
        code,
        "unauthorized" | "auth_key_unregistered" | "session_revoked" | "session_expired"
    )
}
#[test]
fn expired_session_not_network() {
    for code in [
        "unauthorized",
        "auth_key_unregistered",
        "session_revoked",
        "session_expired",
    ] {
        assert_eq!(explain(Failure::Startup(code.into())), EXPIRED);
        assert!(!crate::links::transient(code));
    }
    for code in [
        "missing_session",
        "invalid_session",
        "account_mismatch",
        "network",
    ] {
        assert_ne!(explain(Failure::Startup(code.into())), EXPIRED);
    }
    let mut w = crate::ipc::tests::open("expired").unwrap();
    assert_eq!(groups(&mut w), Err(EXPIRED));
}
fn explain(f: Failure) -> &'static str {
    match f {
        Failure::Identity => "账号身份不匹配，已停止连接",
        Failure::Startup(code) if expired(&code) => EXPIRED,
        Failure::Startup(code) if code == "account_mismatch" => "账号身份不匹配，已停止连接",
        Failure::Startup(code) if code == "missing_session" => "本机授权缺失，请重新登录",
        Failure::Startup(code) if code == "invalid_session" => "本机授权无法读取，请重新登录",
        Failure::Timeout | Failure::Disconnected => crate::links::NETWORK,
        Failure::Startup(code) if crate::links::transient(&code) => crate::links::NETWORK,
        Failure::Protocol => "引擎协议不匹配，请重新构建引擎",
        _ => "无法连接授权账号，请检查本机代理和授权状态",
    }
}
pub(crate) fn groups(worker: &mut Worker) -> Result<Vec<Value>> {
    groups_guarded(worker, || Ok(()), |_| {})
}
fn groups_guarded(
    worker: &mut Worker,
    mut check: impl FnMut() -> Result<()>,
    mut received: impl FnMut(Receipt),
) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut cursor = None::<String>;
    let mut cursors = HashSet::new();
    let mut seen = HashSet::new();
    loop {
        check()?;
        let id = worker
            .send(
                json!({"method":"dialogs","cursor":cursor,"limit":100}),
                Duration::from_secs(90),
            )
            .map_err(explain)?;
        let result = worker.receive().map_err(explain);
        // Account::dialogs refreshes the entire snapshot on cursor=None.
        // Slices (including stale-cursor errors) never perform a second RPC.
        if cursor.is_none() {
            let data = result
                .as_ref()
                .ok()
                .filter(|f| f.id == id && f.kind == Kind::Result)
                .map(|f| &f.data);
            received(Receipt::dialogs(data));
        }
        let frame = result?;
        if frame.id != id || frame.kind != Kind::Result {
            if frame.id == id
                && frame.kind == Kind::Error
                && matches!(
                    frame.data.as_str(),
                    Some(crate::links::PLATFORM_WAIT | "transport_flood")
                )
            {
                return Err(crate::links::PLATFORM_WAIT);
            }
            if frame.id == id
                && frame.kind == Kind::Error
                && frame.data.as_str().is_some_and(expired)
            {
                return Err(EXPIRED);
            }
            return Err("读取群组失败，请稍后刷新");
        }
        let page = &frame.data;
        let items = page["items"]
            .as_array()
            .filter(|a| a.len() <= 100)
            .ok_or("会话页无效")?;
        for row in items {
            let key = row["id"].as_str().ok_or("会话 ID 缺失")?;
            if seen.insert(key.to_owned()) {
                rows.push(row.clone());
            }
        }
        match page.get("next") {
            Some(Value::Null) if page["total"].as_u64() == Some(rows.len() as u64) => {
                return Ok(rows);
            }
            Some(Value::String(next)) if !items.is_empty() && cursors.insert(next.clone()) => {
                cursor = Some(next.clone())
            }
            _ => return Err("会话分页不完整，请刷新"),
        }
    }
}
pub(crate) fn checked_groups(worker: &mut Worker, db: &Store, user: i64) -> Result<Vec<Value>> {
    checked_groups_guarded(worker, db, user, || Ok(()), |_| {})
}
pub(crate) fn checked_groups_guarded(
    worker: &mut Worker,
    db: &Store,
    user: i64,
    check: impl FnMut() -> Result<()>,
    mut received: impl FnMut(u64),
) -> Result<Vec<Value>> {
    // Compatibility for untyped guards: this is a budget, NOT throughput.
    checked_groups_metered(worker, db, user, check, |r| received(r.budget()))
}
pub(crate) fn checked_groups_metered(
    worker: &mut Worker,
    db: &Store,
    user: i64,
    mut check: impl FnMut() -> Result<()>,
    received: impl FnMut(Receipt),
) -> Result<Vec<Value>> {
    if db.cooling(user).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    let result = groups_guarded(
        worker,
        || {
            check()?;
            if db.cooling(user).map_err(|_| "冷却状态异常")? {
                return Err("平台等待尚未结束");
            }
            Ok(())
        },
        received,
    );
    crate::links::enforce_wait(db, user, worker, result)
}

#[test]
fn group_flood_wait_persists_and_stops_next_refresh() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("tasks.db");
    let db = Store::open(&path).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    let mut worker = crate::ipc::tests::open("flood").unwrap();
    assert_eq!(
        checked_groups(&mut worker, &db, 42),
        Err("平台等待，请稍后继续")
    );
    drop(db);
    let db = Store::open(&path).unwrap();
    let mut good = crate::ipc::tests::open("groups").unwrap();
    assert_eq!(checked_groups(&mut good, &db, 42), Err("平台等待尚未结束"));
    assert!(!db.cooling(43).unwrap());
}
pub(crate) fn connect(app: AppHandle, proxy: String) -> Result<(Worker, PathBuf, u64)> {
    let data = data_dir(&app)?;
    let root = app
        .state::<Workspace>()
        .0
        .lock()
        .map_err(|_| "目录状态异常")?
        .clone()
        .ok_or("请先选择媒体目录")?;
    connect_root(data, proxy, root)
}
pub(crate) fn connect_root(
    data: PathBuf,
    proxy: String,
    root: PathBuf,
) -> Result<(Worker, PathBuf, u64)> {
    connect_tuned(data, proxy, root, Default::default())
}
pub(crate) fn connect_tuned(
    data: PathBuf,
    proxy: String,
    root: PathBuf,
    tuning: crate::profile::Tuning,
) -> Result<(Worker, PathBuf, u64)> {
    let endpoint = crate::proxy::endpoint(&proxy)?;
    inspect(&root, &data)?;
    let (user, binding) = owner(&data)?.ok_or("请先登录")?;
    let profile = Profile::acquire(&data, std::num::NonZeroU64::MIN)
        .map_err(|_| crate::storage::subscriptions::PROFILE_BUSY)?;
    let profile = profile
        .tuned(tuning)
        .with_reserve(&Store::open(&data.join("tasks.db")).map_err(|_| "读取安全预留失败")?)?;
    let worker = Worker::start(
        profile,
        &executable()?,
        endpoint,
        &root,
        user,
        &binding,
        Duration::from_secs(45),
    )
    .map_err(explain)?;
    Ok((worker, root, user))
}
fn account_card(me: &Value, user: u64) -> Result<Value> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if me["id"].as_str().and_then(|id| id.parse::<u64>().ok()) != Some(user)
        || me["kind"] != "private"
    {
        return Err("本人资料与当前账号不符");
    }
    let title = me["title"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect::<String>();
    let username = me["username"]
        .as_str()
        .filter(|s| s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let avatar = me["avatar"]
        .as_str()
        .filter(|s| s.len() <= 12288)
        .and_then(|s| {
            let raw = STANDARD.decode(s).ok()?;
            let reader = image::ImageReader::with_format(
                std::io::Cursor::new(&raw),
                image::ImageFormat::Jpeg,
            );
            let (w, h) = reader.into_dimensions().ok()?;
            if w > 255 || h > 255 {
                return None;
            }
            let img = image::load_from_memory_with_format(&raw, image::ImageFormat::Jpeg).ok()?;
            let mut png = std::io::Cursor::new(Vec::new());
            img.thumbnail(64, 64)
                .write_to(&mut png, image::ImageFormat::Png)
                .ok()?;
            Some(format!(
                "data:image/png;base64,{}",
                STANDARD.encode(png.into_inner())
            ))
        });
    Ok(json!({"title":title,"username":username,"avatar":avatar}))
}
#[test]
fn account_card_filters_private_fields() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mut me = json!({"id":"42","kind":"private","title":"样例\n","username":"sample","phone":"private","avatar":"invalid"});
    assert!(account_card(&me, 7).is_err());
    assert_eq!(
        account_card(&me, 42).unwrap(),
        json!({"title":"样例","username":"sample","avatar":null})
    );
    let mut jpeg = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(24, 24)
        .write_to(&mut jpeg, image::ImageFormat::Jpeg)
        .unwrap();
    me["avatar"] = json!(STANDARD.encode(jpeg.into_inner()));
    assert!(
        account_card(&me, 42).unwrap()["avatar"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
}
#[tauri::command]
pub async fn list_groups(app: AppHandle, proxy: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, account, root) = crate::links::download::context(&app)?;
        if db.cooling(account).map_err(|_| "冷却状态异常")? {
            return Err("平台等待尚未结束");
        }
        let _permit = crate::storage::dispatch::direct(0, crate::storage::dispatch::Work::Updates)?;
        crate::links::browse::with_desktop_worker(&app, proxy.clone(), |worker, user| {
            if user != account as u64 {
                return Err("账号已变更");
            }
            let identity = crate::links::query(worker, json!({"method":"identity"}));
            let me = account_card(
                &crate::links::enforce_wait(&db, account, worker, identity)?,
                user,
            )?;
            let mut rows = checked_groups(worker, &db, account)?;
            crate::web::remember_groups(user as i64, &rows);
            let (_, active, current) = crate::links::download::context(&app)?;
            if active != account || current != root {
                return Err("账号或目录已改变");
            }
            crate::links::browse::retain_browse(worker, user, Path::new(&root), &proxy);
            let favorites = db.favorites(account).map_err(|_| "读取本机收藏失败")?;
            for row in &mut rows {
                row["favorite"] =
                    Value::Bool(row["id"].as_str().is_some_and(|id| favorites.contains(id)));
            }
            Ok(json!({"me":me,"groups":rows}))
        })
    })
    .await
    .map_err(|_| "读取群组异常")?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_owner_restart_and_ambiguity() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        assert_eq!(owner(data).unwrap(), None);
        let path = data.join("tasks.db");
        Store::open(&path)
            .unwrap()
            .register(42, "a".repeat(64))
            .unwrap();
        assert_eq!(owner(data).unwrap(), Some((42, "a".repeat(64))));
        Store::open(&path)
            .unwrap()
            .register(43, "b".repeat(64))
            .unwrap();
        assert!(owner(data).is_err());
    }
    #[test]
    fn folder_boundaries_and_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let root = tmp.path().join("media");
        std::fs::create_dir(&data).unwrap();
        assert!(inspect(&root, &data).is_err());
        assert!(inspect(tmp.path(), &data).is_err());
        assert!(inspect(&data, &data).is_err());
        std::fs::create_dir(&root).unwrap();
        assert!(inspect(&root, &data).unwrap() > 0);
        assert_eq!(root.read_dir().unwrap().count(), 0);
    }
}

#[test]
fn isolated_profile_paths() {
    assert!(prepare_dir(Path::new("relative")).is_err());
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("测试 profile");
    let root = prepare_dir(&path).unwrap();
    assert!(root.is_dir());
    assert_eq!(prepare_dir(&path.join(".")).unwrap(), root);
    std::fs::write(root.join("window.json"), b"[]").unwrap();
    assert!(prepare_dir(&root.join("window.json")).is_err());
}

#[cfg(all(unix, test))]
#[test]
fn unix_private_profile_rejects_links_and_shared_permissions() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
    let temp = tempfile::tempdir().unwrap();
    let profile = prepare_dir(&temp.path().join("profile")).unwrap();
    assert_eq!(profile.metadata().unwrap().mode() & 0o777, 0o700);
    let alias = temp.path().join("alias");
    symlink(&profile, &alias).unwrap();
    assert!(prepare_dir(&alias).is_err());
    assert!(inspect(&alias, &profile).is_err());
    std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(prepare_dir(&profile).is_err());
}
