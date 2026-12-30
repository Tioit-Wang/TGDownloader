//! Desktop lookup only. Never resolve a path supplied by the caller.
use super::{Result, Value, context, video::LocalPlayback, video_cover_key};
use tauri::Manager;

pub(crate) fn cover(
    account: i64,
    root: &str,
    id: i64,
    path: &str,
    bytes: u64,
    digest: &str,
) -> Option<String> {
    video_cover_key(account, root, id, path, bytes, digest)
        .ok()
        .map(|key| format!("local-video-v1:{key}"))
}
#[tauri::command]
pub async fn media_duplicates(
    app: tauri::AppHandle,
    row: Value,
    workspace_scope: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, account, root) = context(&app)?;
        if serde_json::to_string(&(account.to_string(), &root))
            .ok()
            .as_ref()
            != Some(&workspace_scope)
        {
            return Err("媒体账号或目录已切换");
        }
        let answer = db.duplicate_page(account, &root, &row, &app.state::<LocalPlayback>())?;
        let (store, current, dir) = context(&app)?;
        if !std::sync::Arc::ptr_eq(&db, &store) || current != account || dir != root {
            return Err("媒体账号或目录已切换");
        }
        Ok(answer)
    })
    .await
    .map_err(|_| "查重线程异常")?
}

#[tauri::command]
pub async fn media_copy_folder(app: tauri::AppHandle, id: i64) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, account, root) = context(&app)?;
        app.state::<LocalPlayback>()
            .copy_folder(&db, account, &root, id, |folder| {
                let (store, current, dir) = context(&app)?;
                if !std::sync::Arc::ptr_eq(&db, &store) || current != account || dir != root {
                    return Err("媒体账号或目录已切换");
                }
                crate::workspace::open_external(folder.as_os_str())
                    .map_err(|_| "系统无法打开此目录")
            })
    })
    .await
    .map_err(|_| "副本定位线程异常")?
}
