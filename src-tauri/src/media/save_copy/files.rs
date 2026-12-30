use super::{File, IO, Path, Result, STALE};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::path::PathBuf;

pub(crate) fn open(path: &Path) -> Result<File> {
    let mut opts = File::options();
    opts.read(true);
    #[cfg(windows)]
    opts.share_mode(1).custom_flags(0x00200000);
    #[cfg(unix)]
    opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    opts.open(path).map_err(|_| STALE)
}
#[cfg(windows)]
pub(crate) fn stamp(file: &File) -> Result<(u32, u32, u32, i64)> {
    use windows_sys::Win32::Storage::FileSystem::*;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: both buffers match their information classes and the borrowed handle remains live.
    unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileBasicInfo,
                (&raw mut basic).cast(),
                std::mem::size_of_val(&basic) as u32,
            ) == 0
            || info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
                != 0
            || info.nNumberOfLinks != 1
        {
            return Err(STALE);
        }
    }
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
        basic.ChangeTime,
    ))
}
#[cfg(unix)]
pub(crate) fn stamp(file: &File) -> Result<(u64, u64, i64, i64)> {
    let m = file.metadata().map_err(|_| STALE)?;
    // SAFETY: geteuid takes no arguments and returns the current process identity.
    if !m.is_file()
        || m.nlink() != 1
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o111 != 0
    {
        return Err(STALE);
    }
    Ok((m.dev(), m.ino(), m.ctime(), m.ctime_nsec()))
}

pub(super) struct Pending {
    pub file: File,
    pub path: PathBuf,
    // Only armed after checking reference absence under an IMMEDIATE lock.
    pub rollback: bool,
}
impl Pending {
    pub fn create(source: &Path) -> Result<Self> {
        let ext = source.extension().and_then(|s| s.to_str()).ok_or(STALE)?;
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| IO)?;
        let path =
            source.with_file_name(format!("copy-{:032x}.{ext}", u128::from_be_bytes(random)));
        let mut opts = File::options();
        opts.create_new(true).read(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        #[cfg(windows)]
        // DELETE is requested only on this newly created handle for safe rollback.
        opts.access_mode(0xc0010000).share_mode(1);
        let file = opts.open(&path).map_err(|_| IO)?;
        Ok(Self {
            file,
            path,
            rollback: false,
        })
    }
    pub fn matches(&self) -> bool {
        let mut opts = File::options();
        opts.read(true);
        #[cfg(windows)]
        opts.access_mode(0x80).custom_flags(0x00200000);
        #[cfg(unix)]
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let Ok(original) = stamp(&self.file) else {
            return false;
        };
        opts.open(&self.path)
            .is_ok_and(|other| stamp(&other) == Ok(original))
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        if !self.rollback || !self.matches() {
            return;
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::Storage::FileSystem::*;
            let flag = FILE_DISPOSITION_INFO { DeleteFile: true };
            // SAFETY: mark only our still-open CREATE_NEW handle for deletion on close.
            unsafe {
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileDispositionInfo,
                    (&raw const flag).cast(),
                    std::mem::size_of_val(&flag) as u32,
                );
            }
        }
        #[cfg(unix)]
        if self.matches() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
