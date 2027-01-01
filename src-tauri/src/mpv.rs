//! One active presentation. Retired workers own their clients until all reads finish.
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

#[cfg(windows)]
mod windows;

type Result<T> = std::result::Result<T, &'static str>;
const STOPPED: &str = "播放会话已结束";
const INVALID: &str = "无效的播放参数";
static CURRENT: Mutex<Option<Arc<Session>>> = Mutex::new(None);

#[derive(Clone, Copy)]
struct Settings {
    start: f64,
    volume: f64,
    muted: bool,
    speed: f64,
    paused: bool,
    remote: bool,
}

#[derive(Default)]
struct Controls {
    pause: Option<bool>,
    seek: Option<f64>,
    volume: Option<f64>,
    mute: Option<bool>,
    speed: Option<f64>,
    buffer: Option<u8>,
    skip_buffer: bool,
}

#[derive(Default)]
struct State {
    controls: Controls,
    target: (u32, u32),
    status: Vec<u8>,
    frame: Option<Vec<u8>>,
    error: Option<&'static str>,
}

struct Session {
    owner: String,
    key: String,
    stop: Arc<AtomicBool>,
    state: Mutex<State>,
    ready: Condvar,
}

impl Session {
    fn new(owner: String, key: String) -> Self {
        Self {
            owner,
            key,
            stop: Arc::default(),
            state: Mutex::new(State {
                status: vec![0; 48],
                ..State::default()
            }),
            ready: Condvar::new(),
        }
    }
    fn cancel(&self) {
        self.stop.store(true, Ordering::Release);
        self.ready.notify_all();
    }
    fn frame(&self, width: u32, height: u32) -> Result<Vec<u8>> {
        let mut state = self.state.lock().map_err(|_| STOPPED)?;
        state.target = (width.clamp(1, 1920), height.clamp(1, 1920));
        let (mut state, _) = self
            .ready
            .wait_timeout_while(state, Duration::from_millis(30), |s| {
                s.frame.is_none() && s.error.is_none() && !self.stop.load(Ordering::Acquire)
            })
            .map_err(|_| STOPPED)?;
        if self.stop.load(Ordering::Acquire) {
            return Err(STOPPED);
        }
        if let Some(err) = state.error {
            return Err(err);
        }
        Ok(state.frame.take().unwrap_or_else(|| state.status.clone()))
    }
}

fn active(owner: &str, key: &str) -> Result<Arc<Session>> {
    CURRENT
        .lock()
        .map_err(|_| STOPPED)?
        .as_ref()
        .filter(|s| s.owner == owner && s.key == key && crate::shell::video_webview(owner))
        .cloned()
        .ok_or(STOPPED)
}

pub fn unload(owner: &str) {
    if let Ok(mut current) = CURRENT.lock() {
        if let Some(old) = current.take_if(|s| s.owner == owner) {
            old.cancel();
        }
    }
}

#[tauri::command]
pub fn mpv_stop(window: tauri::WebviewWindow, session: String) {
    if let Ok(mut current) = CURRENT.lock() {
        if let Some(old) = current.take_if(|s| s.owner == window.label() && s.key == session) {
            old.cancel();
        }
    }
}

#[tauri::command]
pub fn mpv_control(
    window: tauri::WebviewWindow,
    session: String,
    action: String,
    value: f64,
) -> Result<()> {
    let player = active(window.label(), &session)?;
    let mut state = player.state.lock().map_err(|_| STOPPED)?;
    if !value.is_finite() {
        return Err(INVALID);
    }
    match action.as_str() {
        "pause" if value == 0. || value == 1. => state.controls.pause = Some(value == 1.),
        "seek" if value >= 0. => {
            state.controls.seek = Some(value);
            state.frame = None;
        }
        "volume" if (0.0..=1.0).contains(&value) => state.controls.volume = Some(value),
        "mute" if value == 0. || value == 1. => state.controls.mute = Some(value == 1.),
        "speed" if (0.1..=8.0).contains(&value) => state.controls.speed = Some(value),
        "buffer" if (0.0..=3.0).contains(&value) && value.fract() == 0.0 => {
            state.controls.buffer = Some(value as u8);
        }
        "skipBuffer" if value == 1. => state.controls.skip_buffer = true,
        _ => return Err(INVALID),
    }
    Ok(())
}

#[tauri::command]
pub async fn mpv_frame(
    window: tauri::WebviewWindow,
    session: String,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response> {
    let player = active(window.label(), &session)?;
    tauri::async_runtime::spawn_blocking(move || {
        player.frame(width, height).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|_| STOPPED)?
}

#[tauri::command]
pub fn mpv_open(
    window: tauri::WebviewWindow,
    id: i64,
    session: String,
    start: f64,
    volume: f64,
    muted: bool,
    speed: f64,
    paused: bool,
) -> Result<()> {
    if !crate::shell::video_webview(window.label())
        || !(1..(1_i64 << 53)).contains(&id)
        || session.len() != 36
        || !session.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
        || !(0.0..=1.0).contains(&volume)
        || !(0.1..=8.0).contains(&speed)
        || !start.is_finite()
        || start < 0.
    {
        return Err(INVALID);
    }
    let settings = Settings {
        start,
        remote: id >= 1_i64 << 52,
        volume,
        muted,
        speed,
        paused,
    };
    #[cfg(not(windows))]
    {
        let _ = settings;
        Err("暂不支持此平台")
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        let app = window.app_handle().clone();
        let player = Arc::new(Session::new(window.label().to_owned(), session));
        let mut current = CURRENT.lock().map_err(|_| STOPPED)?;
        if let Some(old) = current.take() {
            old.cancel();
        }
        let worker = player.clone();
        std::thread::Builder::new()
            .name("mpv-render".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    windows::play(app, id, settings, &worker)
                }))
                .unwrap_or(Err("原生播放器异常退出"));
                if let Err(err) = result {
                    if let Ok(mut state) = worker.state.lock() {
                        state.error = Some(err);
                    }
                    worker.ready.notify_all();
                }
            })
            .map_err(|_| "无法启动原生播放器")?;
        *current = Some(player);
        Ok(())
    }
}
