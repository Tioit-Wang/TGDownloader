use std::{fs, path::Path};
#[cfg(windows)]
use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use tauri::{
    Emitter, Listener, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
#[cfg(any(windows, target_os = "macos"))]
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tg_downloader::links::cadence;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError, WAIT_OBJECT_0},
    System::Threading::{CreateEventW, INFINITE, SetEvent, WaitForSingleObject},
};

#[cfg(windows)]
type Instance = OwnedHandle;
#[cfg(unix)]
pub struct Instance {
    _lock: fs::File,
}

#[cfg(unix)]
fn lock_instance(dir: &Path) -> std::io::Result<Option<Instance>> {
    fs::create_dir_all(dir)?;
    // Keep the inode in place across launches; the kernel releases the lock on exit.
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("desktop.lock"))?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(Instance { _lock: file })),
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(unix)]
pub fn claim(app: &tauri::AppHandle) -> Result<Option<Instance>, Box<dyn std::error::Error>> {
    Ok(lock_instance(&app_data_dir(app)?)?)
}

#[cfg(windows)]
fn event(name: &str, wake: bool) -> io::Result<Option<OwnedHandle>> {
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    // An auto-reset event retains a wake request even during WebView startup.
    let raw = unsafe { CreateEventW(std::ptr::null(), 0, 0, wide.as_ptr()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let existing = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    if !existing {
        return Ok(Some(handle));
    }
    if wake && unsafe { SetEvent(raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(None)
}
#[cfg(windows)]
fn hidden() -> bool {
    std::env::args_os().skip(1).any(|a| a == "--tray")
}
#[cfg(windows)]
pub fn instance_name(default: &str, profile: Option<&Path>) -> String {
    let Some(raw) = profile else {
        return default.to_owned();
    };
    use std::{
        collections::hash_map::DefaultHasher,
        hash::{Hash, Hasher},
    };
    let mut hasher = DefaultHasher::new();
    raw.hash(&mut hasher);
    format!("{default}.{:016x}", hasher.finish())
}
#[cfg(windows)]
pub fn claim(name: &str) -> io::Result<Option<OwnedHandle>> {
    event(name, !hidden())
}
fn app_data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    Ok(tg_downloader::workspace::data_dir(app)?)
}
#[cfg(any(windows, target_os = "macos"))]
fn reveal(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    sync_visibility(w);
}
fn sync_visibility(w: &WebviewWindow) {
    cadence::set_background(!w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(true));
}
fn restore(path: &Path, max: [u32; 2]) -> LogicalSize<u32> {
    let [width, height] = fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<[u32; 2]>(&s).ok())
        .unwrap_or([1040, 700]);
    LogicalSize::new(
        width.clamp(640, max[0].max(640)),
        height.clamp(500, max[1].max(500)),
    )
}
fn remember(w: &WebviewWindow) {
    if w.is_maximized().unwrap_or(true) || w.is_minimized().unwrap_or(true) {
        return;
    }
    if let (Ok(dir), Ok(size), Ok(scale)) = (
        app_data_dir(w.app_handle()),
        w.inner_size(),
        w.scale_factor(),
    ) {
        let logical = size.to_logical::<u32>(scale);
        if logical.width >= 640 && logical.height >= 500 && fs::create_dir_all(&dir).is_ok() {
            let _ = fs::write(
                dir.join("window.json"),
                format!("[{},{}]", logical.width, logical.height),
            );
        }
    }
}
#[derive(serde::Serialize, serde::Deserialize)]
struct PlayerRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}
fn restore_player(path: &Path, area: [i32; 4]) -> Option<PlayerRect> {
    let raw = fs::read_to_string(path).ok()?;
    let saved: PlayerRect = serde_json::from_str(&raw).ok()?;
    if saved.width < 420 || saved.height < 260 {
        return None;
    }
    let [left, top, width, height] = area;
    let max_w = width.max(420) as u32;
    let max_h = height.max(260) as u32;
    let w = saved.width.min(max_w);
    let h = saved.height.min(max_h);
    let local_x = saved.x.max(0).min(width.saturating_sub(w as i32));
    let local_y = saved.y.max(0).min(height.saturating_sub(h as i32));
    Some(PlayerRect {
        x: left.saturating_add(local_x),
        y: top.saturating_add(local_y),
        width: w,
        height: h,
    })
}
fn logical_work_area(area: tauri::PhysicalRect<i32, u32>, scale: f64) -> Option<[i32; 4]> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    Some([
        (area.position.x as f64 / scale).round() as i32,
        (area.position.y as f64 / scale).round() as i32,
        (area.size.width as f64 / scale).floor().max(1.0) as i32,
        (area.size.height as f64 / scale).floor().max(1.0) as i32,
    ])
}
fn remember_player(w: &WebviewWindow) {
    let (Ok(dir), Ok(size), Ok(pos), Ok(scale), Ok(monitor)) = (
        app_data_dir(w.app_handle()),
        w.inner_size(),
        w.outer_position(),
        w.scale_factor(),
        w.current_monitor(),
    ) else {
        return;
    };
    if !scale.is_finite() || scale <= 0.0 {
        return;
    }
    let logical = size.to_logical::<u32>(scale);
    let origin = monitor
        .map(|m| m.work_area().position.to_logical::<i32>(scale))
        .unwrap_or(tauri::LogicalPosition::new(0, 0));
    let position = pos.to_logical::<i32>(scale);
    let saved = PlayerRect {
        x: position.x.saturating_sub(origin.x),
        y: position.y.saturating_sub(origin.y),
        width: logical.width,
        height: logical.height,
    };
    if saved.width >= 420 && saved.height >= 260 && fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(
            dir.join("player-window.json"),
            serde_json::to_vec(&saved).unwrap_or_default(),
        );
    }
}
fn player_label(token: &str) -> Option<String> {
    (token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| format!("player-{token}"))
}

static ACTIVE_PLAYER: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[allow(dead_code)] // called from the tgdvideo protocol handler once integrated
pub fn video_webview(label: &str) -> bool {
    label == "main"
        || ACTIVE_PLAYER
            .lock()
            .is_ok_and(|active| active.as_deref() == Some(label))
}

fn revoke(label: &str) {
    if let Ok(mut active) = ACTIVE_PLAYER.lock()
        && active.as_deref() == Some(label)
    {
        *active = None;
    }
}

fn player_navigation(url: &tauri::Url) -> bool {
    if url.path() != "/player.html" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let origin = (url.scheme(), url.host_str(), url.port());
    #[cfg(windows)]
    let bundled = ("http", Some("tauri.localhost"), None);
    #[cfg(unix)]
    let bundled = ("tauri", Some("localhost"), None);
    origin == bundled || cfg!(debug_assertions) && origin == ("http", Some("localhost"), Some(1420))
}

// Only the main webview can request a player. No create-window capability
// or application bootstrap in the secondary webview.
fn install_player(main: &WebviewWindow) {
    let app = main.app_handle().clone();
    main.listen("player-window", move |event| {
        let Ok((action, token)) = serde_json::from_str::<(String, String)>(event.payload()) else {
            return;
        };
        let Some(label) = player_label(&token) else {
            return;
        };
        if action == "open" {
            let Ok(mut active) = ACTIVE_PLAYER.lock() else {
                return;
            };
            let previous = active.replace(label.clone());
            drop(active);
            if let Some(old) = previous.and_then(|id| app.get_webview_window(&id)) {
                let _ = old.destroy();
            }
            let app = app.clone();
            // WebView2 creation must not block a synchronous IPC handler.
            tauri::async_runtime::spawn_blocking(move || {
                let url = WebviewUrl::App(format!("player.html#{token}").into());
                let mut builder = WebviewWindowBuilder::new(&app, &label, url)
                    .title("TG Downloader · 独立播放")
                    .inner_size(800., 500.)
                    .min_inner_size(420., 260.);
                if let Some(monitor) = app.primary_monitor().ok().flatten() {
                    let scale = monitor.scale_factor();
                    let bounds = logical_work_area(*monitor.work_area(), scale);
                    if let (Ok(dir), Some(bounds)) = (app_data_dir(&app), bounds) {
                        if let Some(rect) = restore_player(&dir.join("player-window.json"), bounds)
                        {
                            builder = builder
                                .inner_size(rect.width as f64, rect.height as f64)
                                .position(rect.x as f64, rect.y as f64);
                        } else {
                            builder = builder.center();
                        }
                    } else {
                        builder = builder.center();
                    }
                } else {
                    builder = builder.center();
                }
                let result = builder.on_navigation(player_navigation).build();
                if let Ok(player) = result {
                    if !video_webview(&label) {
                        let _ = player.destroy();
                        return;
                    }
                    let app = app.clone();
                    let token = token.clone();
                    let label = label.clone();
                    let save_window = player.clone();
                    player.on_window_event(move |ev| match ev {
                        tauri::WindowEvent::Destroyed => {
                            remember_player(&save_window);
                            revoke(&label);
                            let _ = app.emit_to("main", "player-closed", &token);
                        }
                        tauri::WindowEvent::CloseRequested { .. } => remember_player(&save_window),
                        _ => {}
                    });
                } else {
                    revoke(&label);
                    let _ = app.emit_to("main", "player-closed", token);
                }
            });
        } else if action == "destroy" {
            revoke(&label);
            if let Some(player) = app.get_webview_window(&label) {
                let _ = player.destroy();
            }
        } else if let Some(player) = app.get_webview_window(&label) {
            match action.as_str() {
                "pin" | "unpin" => {
                    let _ = player.set_always_on_top(action == "pin");
                    if let Ok(top) = player.is_always_on_top() {
                        let _ = app.emit_to("main", "player-pinned", (&token, top));
                    }
                }
                _ => {}
            }
        }
    });
}

fn destroy_players(main: &WebviewWindow) {
    if let Ok(mut active) = ACTIVE_PLAYER.lock() {
        *active = None;
    }
    for (label, player) in main.app_handle().webview_windows() {
        if label.starts_with("player-") {
            let _ = player.destroy();
        }
    }
}

pub fn quit(w: &WebviewWindow) {
    cadence::shutdown();
    remember(w);
    let _ = w.eval("window.dispatchEvent(new Event('player-exit'))");
    destroy_players(w);
    w.app_handle().exit(0);
}
pub fn install(app: &tauri::App, instance: Instance) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(unix)]
    app.manage(instance);
    let window = app.get_webview_window("main").ok_or("主窗口不可用")?;
    install_player(&window);
    if let Some(m) = window.current_monitor()? {
        let size = m.work_area().size.to_logical::<u32>(m.scale_factor());
        let saved = restore(
            &app_data_dir(app.handle())?.join("window.json"),
            [
                size.width.saturating_sub(24),
                size.height.saturating_sub(56),
            ],
        );
        window.set_size(saved)?;
        let _ = window.center();
    }
    #[cfg(windows)]
    install_tray(app)?;
    #[cfg(target_os = "macos")]
    if let Err(error) = install_tray(app) {
        eprintln!("托盘不可用: {error}");
    }
    let w = window.clone();
    window.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            cadence::shutdown();
            destroy_players(&w);
        } else if matches!(
            ev,
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_)
        ) {
            sync_visibility(&w);
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            #[cfg(windows)]
            {
                #[cfg(debug_assertions)]
                if std::env::var_os("TGD_TEST_EXIT_ON_CLOSE").as_deref()
                    == Some(std::ffi::OsStr::new("1"))
                {
                    quit(&w);
                    return;
                }
                remember(&w);
                if w.hide().is_ok() {
                    cadence::set_background(true);
                    let _ = w.eval("window.dispatchEvent(new Event('media-pause'))");
                    api.prevent_close()
                }
            }
            #[cfg(unix)]
            {
                api.prevent_close();
                quit(&w);
            }
        }
    });
    // Linux panels need not expose tray icons. Never rely on a tray to recover a Unix window.
    #[cfg(unix)]
    window.show()?;
    #[cfg(windows)]
    if !hidden() {
        window.show()?;
    }
    sync_visibility(&window);
    #[cfg(windows)]
    std::thread::Builder::new()
        .name("instance-wake".into())
        .spawn(move || {
            while unsafe { WaitForSingleObject(instance.as_raw_handle(), INFINITE) }
                == WAIT_OBJECT_0
            {
                reveal(&window);
                let _ = tauri::Emitter::emit_to(&window, "main", "instance-wake", ());
            }
        })?;
    Ok(())
}

#[cfg(any(windows, target_os = "macos"))]
fn install_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "打开 TG Downloader", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出并停止任务", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit_item])?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().ok_or("缺少托盘图标")?.clone())
        .tooltip("TG Downloader · 左键打开，右键退出")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            if let Some(w) = app.get_webview_window("main") {
                match ev.id.as_ref() {
                    "show" => reveal(&w),
                    "quit" => {
                        quit(&w);
                    }
                    _ => {}
                }
            }
        })
        .on_tray_icon_event(|tray, ev| {
            if matches!(
                ev,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) && let Some(w) = tray.app_handle().get_webview_window("main")
            {
                reveal(&w)
            }
        })
        .build(app)?;
    Ok(())
}
#[test]
fn player_navigation_is_local_only() {
    let allowed = |raw: &str| player_navigation(&tauri::Url::parse(raw).unwrap());
    assert_eq!(allowed("tauri://localhost/player.html#token"), cfg!(unix));
    assert_eq!(
        allowed("http://tauri.localhost/player.html#token"),
        cfg!(windows)
    );
    assert_eq!(
        allowed("http://localhost:1420/player.html"),
        cfg!(debug_assertions)
    );
    assert!(!allowed("tauri://localhost:1420/player.html"));
    assert!(!allowed("tauri://localhost/index.html"));
    assert!(!allowed("tauri://localhost.example/player.html"));
}
#[cfg(all(test, unix))]
#[test]
fn profile_lock_releases_on_drop() {
    let dir = tempfile::tempdir().unwrap();
    let owner = lock_instance(dir.path()).unwrap().unwrap();
    assert!(lock_instance(dir.path()).unwrap().is_none());
    assert!(lock_instance(&dir.path().join("other")).unwrap().is_some());
    drop(owner);
    assert!(lock_instance(dir.path()).unwrap().is_some());
}
#[cfg(windows)]
#[test]
fn single_instance_wakes_and_releases() {
    let name = format!(r"Local\tg-test-{}", std::process::id());
    let owner = event(&name, true).unwrap().unwrap();
    assert!(event(&name, false).unwrap().is_none());
    assert_ne!(
        unsafe { WaitForSingleObject(owner.as_raw_handle(), 0) },
        WAIT_OBJECT_0
    );
    assert!(event(&name, true).unwrap().is_none());
    assert_eq!(
        unsafe { WaitForSingleObject(owner.as_raw_handle(), 100) },
        WAIT_OBJECT_0
    );
    drop(owner);
    assert!(event(&name, false).unwrap().is_some());
}
#[test]
fn restore_window_bounds() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("size");
    for (text, expected) in [
        ("bad", [1040, 700]),
        ("[902,603]", [902, 603]),
        ("[0,9999]", [640, 800]),
    ] {
        fs::write(&path, text).unwrap();
        let size = restore(&path, [1200, 800]);
        assert_eq!([size.width, size.height], expected)
    }
}

#[cfg(windows)]
#[test]
fn profile_events_are_independent() {
    let tmp = tempfile::tempdir().unwrap();
    let name = |p: &Path| instance_name("desktop", Some(p));
    assert_eq!(instance_name("desktop", None), "desktop");
    assert_eq!(name(tmp.path()), name(&tmp.path().join(".")));
    assert_ne!(name(tmp.path()), name(&tmp.path().join("other")));
}

#[test]
fn player_window_layout_is_clamped_and_profile_serializable() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("player-window.json");
    let saved = PlayerRect {
        x: 5000,
        y: -900,
        width: 1200,
        height: 800,
    };
    fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    let actual = restore_player(&path, [100, 50, 1600, 900]).unwrap();
    assert_eq!(
        (actual.x, actual.y, actual.width, actual.height),
        (500, 50, 1200, 800)
    );
    assert_eq!(
        logical_work_area(
            tauri::PhysicalRect {
                position: tauri::PhysicalPosition::new(-2400, 0),
                size: tauri::PhysicalSize::new(3000, 1500),
            },
            1.5,
        ),
        Some([-1600, 0, 2000, 1000])
    );
    assert_eq!(
        logical_work_area(
            tauri::PhysicalRect {
                position: tauri::PhysicalPosition::new(0, 0),
                size: tauri::PhysicalSize::new(3000, 1500),
            },
            0.0,
        ),
        None
    );
    fs::write(&path, r#"{"x":0,"y":0,"width":100,"height":100}"#).unwrap();
    assert!(restore_player(&path, [0, 0, 1600, 900]).is_none());
    fs::write(&path, "broken").unwrap();
    assert!(restore_player(&path, [0, 0, 1600, 900]).is_none());
}
