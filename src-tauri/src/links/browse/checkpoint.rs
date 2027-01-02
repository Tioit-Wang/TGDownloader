//! Read-only tmd-grammers v2 partials. The sidecar is a table of raw SHA-256
//! digests, not a receipt for the entire (possibly sparse) data file.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

const CHUNK: u64 = 128 << 10;
const SCAN_BYTES: u64 = 16 << 20;
type Hash = [u8; 32];

pub(super) struct Checkpoint {
    dest: PathBuf,
    names: [String; 2],
    block: u64,
    size: u64,
    scan: Mutex<Scan>,
}

#[derive(Default)]
struct Scan {
    slots: Vec<Slot>,
    cursor: usize,
    file: Option<Stamp>,
}

#[derive(Default, Clone)]
struct Slot {
    hash: Hash,
    valid: bool,
    checked: Option<SystemTime>,
}

#[derive(PartialEq)]
struct Stamp {
    id: (u64, u64),
    length: u64,
    modified: SystemTime,
}

fn canonical(s: &str) -> Option<i64> {
    let n = s.parse::<i64>().ok()?;
    (n != 0 && n.to_string() == s).then_some(n)
}

// dl.rs Item::key. In particular message_id is i32, not i64.
fn identity(stable: &Path, owner: u64, row: &Value) -> Option<(String, u64)> {
    let owner = i64::try_from(owner).ok()?;
    let peer = canonical(row.get("peer")?.as_str()?)?;
    let message = i32::try_from(row.get("message_id")?.as_i64()?).ok()?;
    let media = row.get("media_id")?.as_str()?;
    let (kind, id) = media.split_once(':')?;
    canonical(id)?;
    let size = row.get("size")?.as_u64()?;
    if owner == 0
        || message <= 0
        || !matches!(kind, "document" | "photo")
        || !(1..=8 << 30).contains(&size)
    {
        return None;
    }
    let mut key = Sha256::new();
    key.update(b"tmd-ipc-v2\0");
    key.update(owner.to_le_bytes());
    key.update(peer.to_le_bytes());
    key.update(message.to_le_bytes());
    key.update(size.to_le_bytes());
    key.update(media.as_bytes());
    key.update([0]);
    #[cfg(windows)]
    {
        let stable = stable.to_string_lossy();
        key.update(stable.to_lowercase().as_bytes());
    }
    #[cfg(unix)]
    key.update(stable.as_os_str().as_encoded_bytes());
    Some((format!("tmd-v2:{}", hex(key)), size))
}

fn hex(key: Sha256) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(64);
    for byte in key.finalize() {
        write!(&mut out, "{byte:02x}").unwrap();
    }
    out
}

fn names(identity: &str, size: u64, block: u64) -> [String; 2] {
    let mut key = Sha256::new();
    key.update([0]);
    key.update(identity.as_bytes());
    key.update(size.to_le_bytes());
    key.update(block.to_le_bytes());
    let stem = format!(".tdl-{}", hex(key));
    [format!("{stem}.part"), format!("{stem}.sha256.part")]
}

pub(super) fn open(dest: &Path, owner: u64, row: &Value) -> Option<Checkpoint> {
    let parent = Parent::open(dest.parent()?)?;
    let stable = parent.path.join(dest.file_name()?);
    let (key, size) = identity(&stable, owner, row)?;
    let mut found = None;
    for block in [CHUNK, CHUNK * 2, CHUNK * 4] {
        let names = names(&key, size, block);
        let mut present = 0;
        for name in &names {
            match parent.file(name) {
                Ok(_) => present += 1,
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(_) => return None,
            }
        }
        if present == 0 {
            continue;
        }
        // Upstream refuses conflicting partials, even orphaned halves.
        if present != 2 || found.is_some() {
            return None;
        }
        found = Some(Checkpoint {
            dest: stable.clone(),
            names,
            block,
            size,
            scan: Mutex::default(),
        });
    }
    found
}

fn verified(file: &mut File, start: u64, buf: &mut [u8], hash: &Hash) -> bool {
    *hash != [0; 32]
        && file.seek(SeekFrom::Start(start)).is_ok()
        && file.read_exact(buf).is_ok()
        && Sha256::digest(buf).as_slice() == hash
}

impl Checkpoint {
    // Never pin the writer's files across calls: pause/resume, rename and
    // removal all change what can be read. Each caller owns its seek cursors.
    fn files(&self) -> Option<(File, Stamp, File)> {
        let parent = Parent::open(self.dest.parent()?)?;
        if parent.path != self.dest.parent()? {
            return None;
        }
        let (data, stamp) = parent.file(&self.names[0]).ok()?;
        let (hashes, _) = parent.file(&self.names[1]).ok()?;
        Some((data, stamp, hashes))
    }

    pub(super) fn read(&self, offset: u64) -> Option<Vec<u8>> {
        if offset >= self.size || !offset.is_multiple_of(CHUNK) {
            return None;
        }
        let (mut data, _, mut hashes) = self.files()?;
        let index = offset / self.block;
        let start = index * self.block;
        let mut hash = [0; 32];
        hashes.seek(SeekFrom::Start(index * 32)).ok()?;
        hashes.read_exact(&mut hash).ok()?;
        let mut buf = vec![0; self.block.min(self.size - start) as usize];
        // Never trust a cached range when serving bytes, including siblings
        // of a requested chunk in a 256/512 KiB transfer block.
        if !verified(&mut data, start, &mut buf, &hash) {
            return None;
        }
        let from = (offset - start) as usize;
        let len = (buf.len() - from).min(CHUNK as usize);
        buf.copy_within(from..from + len, 0);
        buf.truncate(len);
        Some(buf)
    }

    pub(super) fn ranges(&self) -> Vec<[u64; 2]> {
        // Only scanners serialize. A startup read never waits on this lock.
        let mut scan = self.scan.lock().unwrap_or_else(|e| e.into_inner());
        let Some((mut data, stamp, hashes)) = self.files() else {
            *scan = Scan::default();
            return vec![];
        };
        let count = self.size.div_ceil(self.block) as usize;
        let mut table = Vec::with_capacity(count * 32);
        if hashes
            .take((count * 32) as u64)
            .read_to_end(&mut table)
            .is_err()
        {
            return vec![];
        }
        if scan
            .file
            .as_ref()
            .is_none_or(|old| old.id != stamp.id || old.length > stamp.length)
        {
            *scan = Scan::default();
            scan.slots.resize(count, Slot::default());
        }
        // Truncated/torn slots and stale data beyond EOF are holes immediately.
        table.truncate(table.len() / 32 * 32);
        table.resize(count * 32, 0);
        for (i, (slot, hash)) in scan
            .slots
            .iter_mut()
            .zip(table.chunks_exact(32))
            .enumerate()
        {
            let end = self.size.min((i as u64 + 1) * self.block);
            if end > stamp.length || hash == [0; 32] {
                *slot = Slot::default();
            } else if hash != slot.hash {
                *slot = Slot::default();
                slot.hash.copy_from_slice(hash);
            }
        }
        // Prioritize newly committed slots over rechecking old data after a
        // write. Bound both initial discovery and repair of in-place damage.
        let mut budget = SCAN_BYTES / self.block;
        let mut buf = vec![0; self.block as usize];
        for fresh in [true, false] {
            let first = scan.cursor;
            for step in 0..count {
                if budget == 0 {
                    break;
                }
                let i = (first + step) % count;
                let slot = &mut scan.slots[i];
                if slot.hash == [0; 32]
                    || slot.checked.is_none() != fresh
                    || slot.checked == Some(stamp.modified)
                {
                    continue;
                }
                let start = i as u64 * self.block;
                let len = self.block.min(self.size - start) as usize;
                slot.valid = verified(&mut data, start, &mut buf[..len], &slot.hash);
                slot.checked = Some(stamp.modified);
                scan.cursor = (i + 1) % count;
                budget -= 1;
            }
        }
        scan.file = Some(stamp);
        let mut ranges: Vec<[u64; 2]> = vec![];
        for (i, slot) in scan.slots.iter().enumerate() {
            if !slot.valid {
                continue;
            }
            let start = i as u64 * self.block;
            let end = self.size.min(start + self.block);
            if let Some(last) = ranges.last_mut().filter(|last| last[1] == start) {
                last[1] = end;
            } else {
                ranges.push([start, end]);
            }
        }
        ranges
    }
}

struct Parent {
    path: PathBuf,
    #[cfg(unix)]
    dir: File,
    #[cfg(windows)]
    _held: Vec<File>,
}

#[cfg(unix)]
impl Parent {
    fn open(path: &Path) -> Option<Self> {
        use std::path::Component;
        let mut parts = path.components();
        if parts.next()? != Component::RootDir {
            return None;
        }
        let mut dir = File::open("/").ok()?;
        let mut stable = PathBuf::from("/");
        for part in parts {
            let Component::Normal(name) = part else {
                return None;
            };
            dir = Self::at(&dir, name, libc::O_DIRECTORY).ok()?;
            stable.push(name);
        }
        Some(Self { path: stable, dir })
    }

    fn at(dir: &File, name: &std::ffi::OsStr, flags: i32) -> io::Result<File> {
        use std::os::{
            fd::{AsRawFd, FromRawFd},
            unix::ffi::OsStrExt,
        };
        let name = std::ffi::CString::new(name.as_bytes())?;
        let flags = flags | libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
        // SAFETY: live directory, single NUL-terminated component, no O_CREAT.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn file(&self, name: &str) -> io::Result<(File, Stamp)> {
        use std::os::unix::fs::MetadataExt;
        let f = Self::at(&self.dir, name.as_ref(), 0)?;
        let m = f.metadata()?;
        if !m.is_file() || m.nlink() != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok((
            f,
            Stamp {
                id: (m.dev(), m.ino()),
                length: m.len(),
                modified: m.modified()?,
            },
        ))
    }
}

#[cfg(windows)]
impl Parent {
    fn open(path: &Path) -> Option<Self> {
        use std::{
            ffi::OsString,
            os::windows::{
                ffi::OsStringExt,
                fs::{MetadataExt, OpenOptionsExt},
                io::AsRawHandle,
            },
            path::{Component, Prefix},
        };
        use windows_sys::Win32::Storage::FileSystem::*;
        let mut parts = path.components();
        if !matches!(parts.next()?, Component::Prefix(p) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
            || parts.next()? != Component::RootDir
        {
            return None;
        }
        let mut prefix = path.ancestors().last()?.to_owned();
        let mut held = Vec::new();
        for part in parts {
            let Component::Normal(name) = part else {
                return None;
            };
            let s = name.to_str()?;
            if s.contains(':') || s.ends_with(['.', ' ']) {
                return None;
            }
            prefix.push(name);
            let dir = File::options()
                .access_mode(FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&prefix)
                .ok()?;
            let meta = dir.metadata().ok()?;
            if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return None;
            }
            held.push(dir);
        }
        // ipc/paths/windows.rs Output::stable retains the verbatim \\?\ prefix.
        let dir = held.last()?;
        let mut buf = vec![0u16; 32768];
        // SAFETY: live directory handle and writable buffer of the stated size.
        let len = unsafe {
            GetFinalPathNameByHandleW(dir.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
        } as usize;
        if len == 0 || len >= buf.len() {
            return None;
        }
        Some(Self {
            path: OsString::from_wide(&buf[..len]).into(),
            _held: held,
        })
    }

    fn file(&self, name: &str) -> io::Result<(File, Stamp)> {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::*;
        let f = File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(self.path.join(name))?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: live file handle and writable information structure.
        if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let m = f.metadata()?;
        if !m.is_file()
            || info.nNumberOfLinks != 1
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok((
            f,
            Stamp {
                id: (info.dwVolumeSerialNumber.into(), index),
                length: m.len(),
                modified: m.modified()?,
            },
        ))
    }
}

#[cfg(test)]
mod tests;
