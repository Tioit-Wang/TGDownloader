//! Last-mile guard shared by the blocking writer, receipts and preview cache.
//! The desktop separately budgets whole jobs across engine processes.
use crate::Result;
use std::{
    collections::HashMap,
    fs::File,
    sync::{LazyLock, Mutex},
};

const UNKNOWN: &str = "disk_space_unknown";
const LOW: &str = "disk_space_low";
const GIB: u64 = 1 << 30;

fn floor(value: Option<std::ffi::OsString>) -> Result<u64> {
    let Some(value) = value else {
        return Ok(5 * GIB);
    };
    let text = value.to_str().ok_or(UNKNOWN)?;
    let n = text.parse::<u64>().map_err(|_| UNKNOWN)?;
    if !text.bytes().all(|b| b.is_ascii_digit()) || !(1..=8192).contains(&n) {
        return Err(UNKNOWN);
    }
    Ok(n * GIB)
}

fn current_floor() -> Result<u64> {
    use std::io::Read;
    let Some(path) = std::env::var_os("TGD_RESERVE_FILE") else {
        return floor(std::env::var_os("TGD_RESERVE_GIB"));
    };
    let path = std::path::Path::new(&path);
    if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(UNKNOWN);
    }
    let mut options = File::options();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.read(true).open(path).map_err(|_| UNKNOWN)?;
    // Desktop holds the exclusive lock across the entire save/rollback.
    file.lock_shared().map_err(|_| UNKNOWN)?;
    let meta = file.metadata().map_err(|_| UNKNOWN)?;
    if !meta.is_file() || !(1..=4).contains(&meta.len()) {
        return Err(UNKNOWN);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o7777 != 0o600
            || meta.nlink() != 1
        {
            return Err(UNKNOWN);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the handle; info is writable.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(UNKNOWN);
        }
    }
    let mut text = String::new();
    (&file)
        .take(5)
        .read_to_string(&mut text)
        .map_err(|_| UNKNOWN)?;
    if text.len() as u64 != meta.len() || text.starts_with('0') {
        return Err(UNKNOWN);
    }
    floor(Some(text.into()))
}

#[cfg(windows)]
type Volume = Vec<u16>;
#[cfg(unix)]
type Volume = u64;

#[cfg(windows)]
fn volume(file: &File) -> Result<Volume> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, VOLUME_NAME_GUID};
    let mut name = vec![0u16; 32768];
    // SAFETY: live file and writable buffer of the advertised size.
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            name.as_mut_ptr(),
            name.len() as u32,
            VOLUME_NAME_GUID,
        )
    } as usize;
    if len == 0 || len >= name.len() {
        return Err(UNKNOWN);
    }
    name.truncate(len);
    let root = name.iter().position(|&c| c == b'}' as u16).ok_or(UNKNOWN)? + 1;
    if name.get(root) != Some(&(b'\\' as u16)) {
        return Err(UNKNOWN);
    }
    name.truncate(root + 1);
    name.push(0);
    Ok(name)
}

#[cfg(windows)]
fn available(_: &File, volume: &Volume) -> Result<u64> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut free = 0;
    // SAFETY: NUL-terminated volume GUID root, writable caller quota, optional outputs null.
    if unsafe {
        GetDiskFreeSpaceExW(
            volume.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(UNKNOWN);
    }
    Ok(free)
}

#[cfg(unix)]
fn volume(file: &File) -> Result<Volume> {
    use std::os::unix::fs::MetadataExt;
    file.metadata().map(|m| m.dev()).map_err(|_| UNKNOWN)
}

#[cfg(unix)]
fn available(file: &File, _: &Volume) -> Result<u64> {
    use std::os::fd::AsRawFd;
    let mut stat = std::mem::MaybeUninit::uninit();
    // SAFETY: live fd; only read the structure after successful initialization.
    if unsafe { libc::fstatvfs(file.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
        return Err(UNKNOWN);
    }
    let stat = unsafe { stat.assume_init() };
    (stat.f_bavail as u64)
        .checked_mul(stat.f_frsize as u64)
        .ok_or(UNKNOWN)
}

static ACTIVE: LazyLock<Mutex<HashMap<Volume, u64>>> = LazyLock::new(Default::default);

pub struct Permit(Volume, u64);
impl Drop for Permit {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = active.get_mut(&self.0) {
            *n -= self.1;
            if *n == 0 {
                active.remove(&self.0);
            }
        }
    }
}

fn admit(free: Result<u64>, reserve: u64, pending: u64, bytes: u64) -> Result<u64> {
    let total = pending.checked_add(bytes).ok_or(LOW)?;
    if free?.checked_sub(total).is_none_or(|left| left < reserve) {
        return Err(LOW);
    }
    Ok(total)
}

#[cfg(test)]
thread_local! {
    pub(crate) static SCRIPT: std::cell::RefCell<std::collections::VecDeque<(u64,Result<u64>)>> = Default::default();
}

pub fn acquire(file: &File, bytes: u64) -> Result<Permit> {
    let reserve = current_floor()?;
    let volume = volume(file)?;
    let mut active = ACTIVE.lock().map_err(|_| UNKNOWN)?;
    let pending = active.get(&volume).copied().unwrap_or(0);
    let free = available(file, &volume);
    #[cfg(test)]
    let free = SCRIPT.with(|s| match s.borrow_mut().pop_front() {
        None => free,
        Some((expected, extra)) => {
            assert_eq!(bytes, expected);
            extra.map(|n| reserve + pending + n)
        }
    });
    let total = admit(free, reserve, pending, bytes)?;
    active.insert(volume.clone(), total);
    Ok(Permit(volume, bytes))
}

#[test]
fn limits_and_concurrent_commitments() {
    assert_eq!(floor(None), Ok(5 * GIB));
    for n in [1, 8192] {
        assert_eq!(floor(Some(n.to_string().into())), Ok(n * GIB));
    }
    for bad in ["0", "8193", "", "-1", "+2", "1.5"] {
        assert_eq!(floor(Some(bad.into())), Err(UNKNOWN));
    }
    assert_eq!(admit(Ok(5 * GIB), 5 * GIB, 0, 1), Err(LOW));
    assert_eq!(admit(Ok(GIB + 10), GIB, 7, 3), Ok(10));
    assert_eq!(admit(Ok(GIB + 10), GIB, 7, 4), Err(LOW));
    assert_eq!(admit(Err(UNKNOWN), GIB, 0, 1), Err(UNKNOWN));
}
