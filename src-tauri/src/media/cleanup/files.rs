use super::*;
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::{fs::File, io::Read};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::*;
const BUSY: &str = "文件被占用、不可访问或无法安全删除；记录已保留";

// Match the v1 video_features stamp. A multi-link file is never an independently
// reclaimable entity, even when the aliases are not known to SQLite.
fn stamp(f: &File) -> Result<String> {
    let m = f.metadata().map_err(|_| BUSY)?;
    if !m.is_file() {
        return Err(STALE);
    }
    #[cfg(windows)]
    let identity = {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let mut basic = FILE_BASIC_INFO::default();
        // SAFETY: both buffers match their classes and f outlives each call.
        unsafe {
            if GetFileInformationByHandle(f.as_raw_handle(), &mut info) == 0
                || GetFileInformationByHandleEx(
                    f.as_raw_handle(),
                    FileBasicInfo,
                    (&raw mut basic).cast(),
                    std::mem::size_of_val(&basic) as u32,
                ) == 0
                || info.nNumberOfLinks != 1
                || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            {
                return Err(STALE);
            }
        }
        format!(
            "{}:{}:{}:{}",
            info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow, basic.ChangeTime
        )
    };
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid takes no arguments.
        if m.nlink() != 1 || m.mode() & 0o111 != 0 || m.uid() != unsafe { libc::geteuid() } {
            return Err(STALE);
        }
        format!("{}:{}:{}:{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec())
    };
    Ok(format!(
        "{identity}:{}:{:?}:{:?}",
        m.len(),
        m.modified().map_err(|_| STALE)?,
        m.created().ok()
    ))
}
fn open(path: &str, delete: bool) -> Result<File> {
    let mut opts = File::options();
    opts.read(true);
    #[cfg(windows)]
    {
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ);
        if delete {
            opts.access_mode(FILE_GENERIC_READ | DELETE).share_mode(0);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let _ = delete;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    opts.open(path).map_err(|_| BUSY)
}
pub(crate) fn identity(path: &str) -> Result<String> {
    stamp(&open(path, false)?)
}
pub(super) fn inspect(s: &Scope, m: &Member, hash: bool) -> Result<(File, String)> {
    let p = super::super::checked(&s.root, &m.path, m.bytes as u64)?;
    let rel = p
        .strip_prefix(&s.canonical)
        .ok()
        .and_then(Path::to_str)
        .ok_or(STALE)?
        .replace(std::path::MAIN_SEPARATOR, "/");
    if rel != m.relative || rel.contains(':') || p.to_str() != Some(&m.path) {
        return Err(STALE);
    }
    let mut f = open(&m.path, false)?;
    let id = stamp(&f)?;
    if hash {
        let mut h = Sha256::new();
        let mut buf = vec![0; 256 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(|_| BUSY)?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        let digest = h
            .finalize()
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect::<String>();
        if digest != m.digest || stamp(&f)? != id {
            return Err(STALE);
        }
    }
    if identity(&m.path)? != id {
        return Err(STALE);
    }
    Ok((f, id))
}
pub(super) fn remove(s: &Scope, m: &Member) -> Result<()> {
    let (_file, current) = inspect(s, m, false)?;
    if current != m.stamp {
        return Err(STALE);
    }
    drop(_file);
    let file = open(&m.path, true)?;
    if stamp(&file)? != m.stamp {
        return Err(STALE);
    }
    #[cfg(windows)]
    {
        // Never reopen by name for deletion. Exclusive access also refuses a
        // playing file, so deferred deletion cannot inflate released bytes.
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: live exclusive handle; layout corresponds to FileDispositionInfo.
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&raw const disposition).cast(),
                std::mem::size_of_val(&disposition) as u32,
            )
        } == 0
        {
            return Err(BUSY);
        }
    }
    #[cfg(unix)]
    {
        if identity(&m.path)? != m.stamp {
            return Err(STALE);
        }
        std::fs::remove_file(&m.path).map_err(|_| BUSY)?;
    }
    drop(file);
    if !matches!(Path::new(&m.path).try_exists(), Ok(false)) {
        return Err(BUSY);
    }
    Ok(())
}
