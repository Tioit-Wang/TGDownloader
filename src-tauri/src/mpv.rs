//! A single, user-initiated native window. No path or URL crosses IPC.
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

#[cfg(windows)]
mod windows;

static CURRENT: Mutex<Option<(String, Arc<AtomicBool>)>> = Mutex::new(None);

#[tauri::command]
pub fn mpv_stop(window: tauri::WebviewWindow, session: String) {
    if window.label() == "main" {
        if let Ok(guard) = CURRENT.lock() {
            if let Some((_, flag)) = guard.as_ref().filter(|(key, _)| key == &session) {
                flag.store(true, Ordering::Release);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct Settings {
    start: f64,
    volume: f64,
    muted: bool,
    speed: f64,
}

#[tauri::command]
pub async fn mpv_play(
    window: tauri::WebviewWindow,
    id: i64,
    session: String,
    start: f64,
    volume: f64,
    muted: bool,
    speed: f64,
) -> Result<f64, &'static str> {
    if window.label() != "main"
        || !(1..(1_i64 << 53)).contains(&id)
        || session.len() != 36
        || !session.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        || !(0.0..=1.0).contains(&volume)
        || !(0.1..=8.0).contains(&speed)
        || !start.is_finite()
        || start < 0.0
    {
        return Err("无效的播放参数");
    }
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut current = CURRENT.lock().map_err(|_| "原生播放器不可用")?;
        if current.is_some() {
            return Err("请先关闭原生播放窗口");
        }
        *current = Some((session, stop.clone()));
    }
    let settings = Settings {
        start,
        volume,
        muted,
        speed,
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            use tauri::Manager;
            windows::play(window.app_handle().clone(), id, settings, stop)
        }
        #[cfg(not(windows))]
        {
            let _ = (
                settings.start,
                settings.volume,
                settings.muted,
                settings.speed,
                stop,
            );
            Err("暂不支持此平台")
        }
    })
    .await;
    *CURRENT.lock().map_err(|_| "原生播放器不可用")? = None;
    result.map_err(|_| "原生播放器异常退出")?
}
