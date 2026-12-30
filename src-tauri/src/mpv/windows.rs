//! ABI: mpv v0.42.0 client.h and stream_cb.h. The DLL stays loaded for the
//! process lifetime. A Client owns all callback lifetimes until terminate_destroy.
use super::{Arc, AtomicBool, Ordering, Settings};
use std::{
    ffi::{CString, c_char, c_void},
    os::windows::ffi::OsStrExt,
    sync::OnceLock,
};
use tauri::http::Request;
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};

type Ptr = *mut c_void;
type Str = *const c_char;
type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "原生播放失败，请使用内置播放器";
const MISSING: &str = "无法加载 libmpv，请检查安装包";
const URI: &std::ffi::CStr = c"tgdmedia://current";

#[repr(C)]
struct Stream {
    cookie: Ptr,
    read: unsafe extern "C" fn(Ptr, *mut u8, u64) -> i64,
    seek: unsafe extern "C" fn(Ptr, i64) -> i64,
    size: unsafe extern "C" fn(Ptr) -> i64,
    close: unsafe extern "C" fn(Ptr),
    cancel: Option<unsafe extern "C" fn(Ptr)>,
}
struct Source {
    size: i64,
    stop: Arc<AtomicBool>,
    fetch: Box<dyn Fn(i64, i64) -> Option<Vec<u8>> + Send + Sync>,
}
struct Cursor {
    source: Arc<Source>,
    at: i64,
}

// mpv serializes read/seek/size per opened cookie. Separate opens get independent cursors.
unsafe extern "C" fn read(p: Ptr, buf: *mut u8, len: u64) -> i64 {
    let cursor = unsafe { &mut *p.cast::<Cursor>() };
    let source = &cursor.source;
    if source.stop.load(Ordering::Acquire) {
        return -1;
    }
    let count = (source.size - cursor.at).min(len.min(2 << 20) as i64);
    if count <= 0 {
        return 0;
    }
    let bytes = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        (source.fetch)(cursor.at, count)
    }));
    let Ok(Some(bytes)) = bytes else {
        return -1;
    };
    if bytes.is_empty() || bytes.len() > count as usize || source.stop.load(Ordering::Acquire) {
        return -1;
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), buf, bytes.len()) };
    cursor.at += bytes.len() as i64;
    bytes.len() as i64
}
unsafe extern "C" fn seek(p: Ptr, offset: i64) -> i64 {
    let cursor = unsafe { &mut *p.cast::<Cursor>() };
    if !(0..=cursor.source.size).contains(&offset) {
        return -1;
    }
    cursor.at = offset;
    offset
}
unsafe extern "C" fn size(p: Ptr) -> i64 {
    unsafe { (&*p.cast::<Cursor>()).source.size }
}
unsafe extern "C" fn close(p: Ptr) {
    drop(unsafe { Box::from_raw(p.cast::<Cursor>()) });
}
unsafe extern "C" fn open(data: Ptr, uri: Str, out: *mut Stream) -> i32 {
    if unsafe { std::ffi::CStr::from_ptr(uri) } != URI {
        return -13;
    }
    let source = unsafe { &*data.cast::<Arc<Source>>() }.clone();
    let cookie = Box::into_raw(Box::new(Cursor { source, at: 0 })).cast();
    unsafe {
        out.write(Stream {
            cookie,
            read,
            seek,
            size,
            close,
            cancel: None,
        })
    };
    0
}

#[repr(C)]
struct Event {
    id: i32,
    error: i32,
    reply: u64,
    data: Ptr,
}
type Open = unsafe extern "C" fn(Ptr, Str, *mut Stream) -> i32;
struct Api {
    create: unsafe extern "C" fn() -> Ptr,
    destroy: unsafe extern "C" fn(Ptr),
    option: unsafe extern "C" fn(Ptr, Str, Str) -> i32,
    init: unsafe extern "C" fn(Ptr) -> i32,
    register: unsafe extern "C" fn(Ptr, Str, Ptr, Open) -> i32,
    command: unsafe extern "C" fn(Ptr, *const Str) -> i32,
    wait: unsafe extern "C" fn(Ptr, f64) -> *const Event,
    property: unsafe extern "C" fn(Ptr, Str, i32, Ptr) -> i32,
}
fn load() -> Result<Api> {
    let exe = std::env::current_exe().map_err(|_| MISSING)?;
    let mut dll = exe.with_file_name("libmpv-2.dll");
    if cfg!(debug_assertions) && !dll.is_file() {
        dll = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/mpv/libmpv-2.dll");
    }
    let path: Vec<_> = dll.as_os_str().encode_wide().chain([0]).collect();
    // Absolute app path, system DLL dependencies only. Never search cwd or PATH.
    unsafe {
        let module = LoadLibraryExW(
            path.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        );
        if module.is_null() {
            return Err(MISSING);
        }
        macro_rules! symbol {
            ($name:expr) => {
                std::mem::transmute(GetProcAddress(module, $name.as_ptr().cast()).ok_or(MISSING)?)
            };
        }
        let version: unsafe extern "C" fn() -> u32 = symbol!(c"mpv_client_api_version");
        if version() >> 16 != 2 {
            return Err(MISSING);
        }
        Ok(Api {
            create: symbol!(c"mpv_create"),
            destroy: symbol!(c"mpv_terminate_destroy"),
            option: symbol!(c"mpv_set_option_string"),
            init: symbol!(c"mpv_initialize"),
            register: symbol!(c"mpv_stream_cb_add_ro"),
            command: symbol!(c"mpv_command"),
            wait: symbol!(c"mpv_wait_event"),
            property: symbol!(c"mpv_get_property"),
        })
    }
}
struct Client(&'static Api, Ptr);
impl Drop for Client {
    fn drop(&mut self) {
        unsafe { (self.0.destroy)(self.1) }
    }
}
fn check(value: i32) -> Result<()> {
    if value < 0 { Err(FAILED) } else { Ok(()) }
}

fn run(source: Arc<Source>, s: Settings, extra: &[(&str, &str)]) -> Result<f64> {
    static API: OnceLock<Result<Api>> = OnceLock::new();
    let api = API.get_or_init(load).as_ref().map_err(|e| *e)?;
    let handle = unsafe { (api.create)() };
    if handle.is_null() {
        return Err(FAILED);
    }
    // Borrowed callback data is valid until this guard has joined all mpv workers.
    let _client = Client(api, handle);
    let option = |name: &str, value: &str| {
        let name = CString::new(name).map_err(|_| FAILED)?;
        let value = CString::new(value).map_err(|_| FAILED)?;
        check(unsafe { (api.option)(handle, name.as_ptr(), value.as_ptr()) })
    };
    for (k, v) in [
        ("config", "no"),
        ("load-scripts", "no"),
        ("ytdl", "no"),
        ("autoload-files", "no"),
        ("input-default-bindings", "yes"),
        ("input-vo-keyboard", "yes"),
        ("drag-and-drop", "no"),
        ("osc", "yes"),
        ("vo", "gpu-next"),
        ("title", "TG Downloader · 原生播放"),
        ("demuxer", "lavf"),
        ("access-references", "no"),
        ("cache-on-disk", "no"),
        ("demuxer-max-bytes", "8MiB"),
        ("demuxer-readahead-secs", "3"),
    ] {
        option(k, v)?;
    }
    option("start", &format!("{:.3}", s.start))?;
    option("volume", &(s.volume * 100.).to_string())?;
    option("mute", if s.muted { "yes" } else { "no" })?;
    option("speed", &s.speed.to_string())?;
    for &(k, v) in extra {
        option(k, v)?;
    }
    let mut position = -1.0_f64;
    let mut started = false;
    // Synchronous event and property APIs, only this worker accesses the client handle.
    unsafe {
        check((api.init)(handle))?;
        check((api.register)(
            handle,
            c"tgdmedia".as_ptr(),
            std::ptr::from_ref(&source).cast_mut().cast(),
            open,
        ))?;
        let args = [c"loadfile".as_ptr(), URI.as_ptr(), std::ptr::null()];
        check((api.command)(handle, args.as_ptr()))?;
        while !source.stop.load(Ordering::Acquire) {
            let event = &*(api.wait)(handle, 0.1);
            match event.id {
                1 => break, // shutdown
                7 => {
                    // end-file: reason is the first int in mpv_event_end_file
                    if !started || (!event.data.is_null() && *event.data.cast::<i32>() == 4) {
                        return Err(FAILED);
                    }
                    break;
                }
                21 => started = true, // playback-restart
                _ => {}
            }
            if started {
                let mut value = 0.0_f64;
                if (api.property)(
                    handle,
                    c"time-pos".as_ptr(),
                    5,
                    std::ptr::from_mut(&mut value).cast(),
                ) >= 0
                    && value.is_finite()
                {
                    position = value;
                }
            }
        }
    }
    Ok(position)
}

pub(super) fn play(
    app: tauri::AppHandle,
    id: i64,
    settings: Settings,
    stop: Arc<AtomicBool>,
) -> Result<f64> {
    let request = move |range: Option<(i64, i64)>| {
        let mut req = Request::builder()
            .uri(format!("http://tgdvideo.localhost/{id}"))
            .header("Origin", "http://tauri.localhost");
        req = match range {
            Some((start, count)) => {
                req.header("Range", format!("bytes={start}-{}", start + count - 1))
            }
            None => req.method("HEAD"),
        };
        Some(tg_downloader::media::video::serve(
            &app,
            true,
            req.body(vec![]).ok()?,
        ))
    };
    let head = request(None).filter(|r| r.status() == 200).ok_or(FAILED)?;
    let size = head
        .headers()
        .get("Content-Length")
        .and_then(|v| v.to_str().ok()?.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .ok_or(FAILED)?;
    let fetch = Box::new(move |at, count| {
        let response = request(Some((at, count)))?;
        (response.status() == 206).then(|| response.into_body())
    });
    run(Arc::new(Source { size, stop, fetch }), settings, &[])
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_cursor() {
        let stop = Arc::new(AtomicBool::new(false));
        let mut cur = Cursor {
            at: 0,
            source: Arc::new(Source {
                size: 8,
                stop: stop.clone(),
                fetch: Box::new(|at, n| Some(vec![at as u8; n.min(3) as usize])),
            }),
        };
        let ptr = std::ptr::from_mut(&mut cur).cast();
        let mut buf = [0; 8];
        unsafe {
            assert_eq!(read(ptr, buf.as_mut_ptr(), 8), 3);
            assert_eq!(seek(ptr, 9), -1);
            assert_eq!(seek(ptr, 7), 7);
            assert_eq!(read(ptr, buf.as_mut_ptr(), 8), 1);
            assert_eq!(buf[0], 7);
            assert_eq!(read(ptr, buf.as_mut_ptr(), 8), 0);
            stop.store(true, Ordering::Release);
            assert_eq!(read(ptr, buf.as_mut_ptr(), 8), -1);
        }
    }
    #[test]
    #[ignore = "requires prepared libmpv and TGD_MPV_SAMPLE"]
    fn native_seek() {
        use std::io::{Read, Seek, SeekFrom};
        let file = std::fs::File::open(std::env::var_os("TGD_MPV_SAMPLE").unwrap()).unwrap();
        let size = file.metadata().unwrap().len() as i64;
        let file = std::sync::Mutex::new(file);
        let source = Arc::new(Source {
            size,
            stop: Arc::new(AtomicBool::new(false)),
            fetch: Box::new(move |at, n| {
                let mut f = file.lock().ok()?;
                f.seek(SeekFrom::Start(at as u64)).ok()?;
                let mut bytes = vec![0; n.min(131072) as usize];
                f.read_exact(&mut bytes).ok()?;
                Some(bytes)
            }),
        });
        let start = std::env::var("TGD_MPV_START")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0.0);
        let s = Settings {
            start,
            volume: 0.,
            muted: true,
            speed: 1.,
        };
        let position = run(
            source,
            s,
            &[
                (
                    "vo",
                    if std::env::var_os("TGD_MPV_VISIBLE").is_some() {
                        "gpu-next"
                    } else {
                        "null"
                    },
                ),
                ("audio", "no"),
                ("length", "1.5"),
            ],
        )
        .unwrap();
        assert!(
            (start + 0.8..start + 2.).contains(&position),
            "position={position}"
        );
    }
}
