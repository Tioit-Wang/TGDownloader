use super::*;
#[cfg(windows)]
fn change_sequence(file: &File) -> Option<i64> {
    use std::{mem::offset_of, os::windows::io::AsRawHandle, ptr};
    use windows_sys::Win32::System::{
        IO::DeviceIoControl,
        Ioctl::{FSCTL_READ_FILE_USN_DATA, USN_RECORD_V2, USN_RECORD_V3},
    };
    // Two writes can share all FILE_BASIC_INFO timestamps. Read only this
    // handle's change sequence, not the volume journal. Some volumes lack USNs.
    let mut buf = [0u8; 1024];
    let mut len = 0;
    // SAFETY: synchronous call on a borrowed handle with a live output buffer.
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle(),
            FSCTL_READ_FILE_USN_DATA,
            ptr::null(),
            0,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
            &mut len,
            ptr::null_mut(),
        )
    };
    if ok == 0 || len < 8 {
        return None;
    }
    let offset = match u16::from_le_bytes([buf[4], buf[5]]) {
        2 => offset_of!(USN_RECORD_V2, Usn),
        3 => offset_of!(USN_RECORD_V3, Usn),
        _ => return None,
    };
    let record = buf.get(..len as usize)?;
    Some(i64::from_le_bytes(
        record.get(offset..offset + 8)?.try_into().ok()?,
    ))
}

#[cfg(windows)]
pub(crate) fn windows_identity(file: &File, independent: bool) -> Option<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FileBasicInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: the borrowed handle is live; both output buffers match the requested layout.
    unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileBasicInfo,
                (&raw mut basic).cast(),
                std::mem::size_of_val(&basic) as u32,
            ) == 0
        {
            return None;
        }
    }
    if independent
        && (info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    {
        return None;
    }
    let mut stamp = format!(
        "{}:{}:{}:{}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow, basic.ChangeTime
    );
    if let Some(usn) = change_sequence(file) {
        stamp.push_str(&format!(":usn{usn}"));
    }
    Some(stamp)
}
#[cfg(windows)]
fn identity(file: &File) -> Option<String> {
    windows_identity(file, false)
}
#[cfg(unix)]
fn identity(file: &File) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata().ok()?;
    if m.mode() & 0o111 != 0 || !super::super::unix::owned(&m) {
        return None;
    }
    Some(format!(
        "{}:{}:{}:{}",
        m.dev(),
        m.ino(),
        m.ctime(),
        m.ctime_nsec()
    ))
}
pub(super) fn open(s: &Scope, v: &Source) -> Option<(File, String)> {
    let p = crate::media::checked(&s.root, &v.path, v.bytes.try_into().ok()?).ok()?;
    let rel = p.strip_prefix(&s.canonical).ok()?;
    if rel.to_str()?.replace(std::path::MAIN_SEPARATOR, "/") != v.bound
        || !matches!(
            p.extension()?.to_str()?.to_ascii_lowercase().as_str(),
            "mp4" | "mkv" | "webm"
        )
        || rel.to_str()?.contains(':')
        || !p.symlink_metadata().ok()?.is_file()
    {
        return None;
    }
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.share_mode(1).custom_flags(0x00200000);
    }
    let file = opts.open(&p).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() != v.bytes as u64 || p.canonicalize().ok()? != p {
        return None;
    }
    let stamp = format!(
        "{}:{}:{:?}:{:?}",
        identity(&file)?,
        meta.len(),
        meta.modified().ok()?,
        meta.created().ok()
    );
    Some((file, stamp))
}
