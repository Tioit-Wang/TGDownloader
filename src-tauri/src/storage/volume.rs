//! Shared write-volume admission for downloads, cache and migration.
pub(super) const SCHEMA: &str = "
CREATE TABLE volume_policy(id INTEGER PRIMARY KEY CHECK(id=1), reserve_gib INTEGER NOT NULL CHECK(reserve_gib BETWEEN 1 AND 8192));
INSERT INTO volume_policy VALUES(1,5);
ALTER TABLE tasks ADD COLUMN write_authorized INTEGER NOT NULL DEFAULT 0 CHECK(write_authorized IN (0,1));
ALTER TABLE tasks ADD COLUMN space_offset INTEGER NOT NULL DEFAULT 0 CHECK(space_offset>=0);
ALTER TABLE tasks ADD COLUMN space_blocked INTEGER NOT NULL DEFAULT 0 CHECK(space_blocked IN (0,1));
ALTER TABLE tasks ADD COLUMN user_blocked INTEGER NOT NULL DEFAULT 0 CHECK(user_blocked IN (0,1));
CREATE TRIGGER revoke_rebound_writes AFTER UPDATE OF binding ON accounts WHEN OLD.binding<>NEW.binding BEGIN
  UPDATE tasks SET write_authorized=0 WHERE account=NEW.id;
END;
CREATE TRIGGER revoke_signed_out_writes AFTER INSERT ON signed_out BEGIN
  UPDATE tasks SET write_authorized=0 WHERE account=NEW.account;
END;
";

use super::{Error, Store};
pub(crate) mod live;
use std::path::{Path, PathBuf};
pub const GIB: u64 = 1 << 30;
pub const LOW: &str = "磁盘空间不足，已暂停写入";
pub const LOST: &str = "媒体目录失效或不可写，请检查后继续";
pub const UNKNOWN: &str = "无法确认写入卷或磁盘余量，已暂停写入";
pub type Result<T> = std::result::Result<T, &'static str>;

impl Store {
    pub fn volume_reserve(&self, gib: Option<u64>) -> Result<u64> {
        if gib.is_some_and(|n| !(1..=8192).contains(&n)) {
            return Err("安全预留应为 1 至 8192 GiB 的整数");
        }
        self.call(move |db| match gib {
            Some(n) => live::save(db, n),
            None => live::read(db),
        })
        .map(|n| n * GIB)
        .map_err(|_| UNKNOWN)
    }
}

// Resolve the closest existing ancestor of the actual output, not the root
// selected in settings. Only ENOENT permits ascending; fail on broken links.
fn directory(target: &Path) -> Result<PathBuf> {
    if !target.is_absolute()
        || target
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(LOST);
    }
    for path in target.ancestors() {
        match path.symlink_metadata() {
            Ok(_) => {
                let real = path.canonicalize().map_err(|_| LOST)?;
                if real.is_dir() {
                    return Ok(real);
                }
                if path == target
                    && real.is_file()
                    && path.parent().and_then(|p| p.canonicalize().ok()).as_deref() == real.parent()
                {
                    return Ok(real.parent().ok_or(LOST)?.to_owned());
                }
                return Err(LOST);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(LOST),
        }
    }
    Err(LOST)
}

#[cfg(unix)]
fn identity(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    Ok(format!(
        "dev:{}",
        path.metadata().map_err(|_| UNKNOWN)?.dev()
    ))
}

#[cfg(windows)]
fn identity(path: &Path) -> Result<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    let input: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut mount = vec![0u16; 32768];
    let mut guid = [0u16; 64];
    // SAFETY: input is NUL terminated. Both Windows output buffers are live,
    // distinct, and sized in WCHARs; only use the mount on success.
    unsafe {
        if GetVolumePathNameW(input.as_ptr(), mount.as_mut_ptr(), mount.len() as u32) == 0
            || GetVolumeNameForVolumeMountPointW(
                mount.as_ptr(),
                guid.as_mut_ptr(),
                guid.len() as u32,
            ) == 0
        {
            return Err(UNKNOWN);
        }
    }
    let len = guid
        .iter()
        .position(|&x| x == 0)
        .filter(|&n| n > 0)
        .ok_or(UNKNOWN)?;
    Ok(String::from_utf16(&guid[..len])
        .map_err(|_| UNKNOWN)?
        .to_ascii_lowercase())
}

fn probe(target: &Path) -> Result<(String, u64)> {
    probe_space(target, |dir| fs2::available_space(dir).map_err(|_| UNKNOWN))
}

fn probe_space(
    target: &Path,
    mut available: impl FnMut(&Path) -> Result<u64>,
) -> Result<(String, u64)> {
    let mut dir = directory(target)?;
    let id = identity(&dir)?;
    // The engine can create the destination's missing parents while we sample.
    // Each retry must descend on the same volume. Bound retries by path depth.
    for _ in target.ancestors() {
        let free = available(&dir)?;
        let current = directory(target)?;
        if !current.starts_with(&dir) || identity(&current)? != id {
            return Err(LOST);
        }
        if current == dir {
            return Ok((id, free));
        }
        dir = current;
    }
    Err(LOST)
}

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
static HELD: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Default::default);
type Probe = fn(&Path) -> Result<(String, u64)>;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub volume: String,
    pub free: u64,
    pub reserve: u64,
    pub committed: u64,
    pub requested: u64,
    pub allowed: bool,
    pub warning: bool,
    pub reason: Option<&'static str>,
}

// A write can consume the last byte ABOVE the floor. At the floor even
// zero-length admission fails. Existing commitments may drain to the floor.
pub(crate) fn report(
    volume: String,
    free: u64,
    reserve: u64,
    committed: u64,
    requested: u64,
) -> Report {
    let after = free
        .checked_sub(committed)
        .and_then(|n| n.checked_sub(requested));
    let allowed = free > reserve && after.is_some_and(|n| n >= reserve);
    Report {
        volume,
        free,
        reserve,
        committed,
        requested,
        allowed,
        warning: allowed && after.is_some_and(|n| n <= reserve + GIB),
        reason: (!allowed).then_some("space"),
    }
}

/// An advisory snapshot, never permission to write. Acquire a Lease for that.
pub fn status(db: &Store, target: &Path, bytes: u64) -> Result<Report> {
    let reserve = db.volume_reserve(None)?;
    let held = HELD.lock().map_err(|_| UNKNOWN)?;
    let (id, free) = probe(target)?;
    let outstanding = held.get(&id).copied().unwrap_or_default();
    Ok(report(id, free, reserve, outstanding, bytes))
}

/// Hold across the write (including all error paths). For a migration or cache
/// writer acquire per chunk or for the whole output, call check before each
/// chunk and acknowledge only the bytes actually written to this volume.
#[must_use]
pub struct Lease {
    target: PathBuf,
    volume: String,
    remaining: u64,
    probe: Probe,
}
impl Lease {
    pub fn acquire(db: &Store, target: &Path, bytes: u64) -> Result<(Self, Report)> {
        Self::with_probe(db, target, bytes, probe)
    }
    pub(crate) fn with_probe(
        db: &Store,
        target: &Path,
        bytes: u64,
        probe: Probe,
    ) -> Result<(Self, Report)> {
        let reserve = db.volume_reserve(None)?;
        let mut held = HELD.lock().map_err(|_| UNKNOWN)?;
        let (id, free) = probe(target)?;
        let committed = held.get(&id).copied().unwrap_or_default();
        let state = report(id.clone(), free, reserve, committed, bytes);
        if !state.allowed {
            return Err(LOW);
        }
        if bytes > 0 {
            held.insert(id.clone(), committed + bytes);
        }
        Ok((
            Self {
                target: target.to_owned(),
                volume: id,
                remaining: bytes,
                probe,
            },
            state,
        ))
    }
    pub fn check(&self, db: &Store, next: u64) -> Result<Report> {
        if next > self.remaining {
            return Err(LOW);
        }
        let reserve = db.volume_reserve(None)?;
        let held = HELD.lock().map_err(|_| UNKNOWN)?;
        let (id, free) = (self.probe)(&self.target)?;
        if id != self.volume {
            return Err(LOST);
        }
        let committed = held.get(&id).copied().unwrap_or_default();
        let state = report(id, free, reserve, committed, 0);
        if !state.allowed {
            return Err(LOW);
        }
        Ok(state)
    }
    pub fn written(&mut self, bytes: u64) -> Result<()> {
        let left = self.remaining.checked_sub(bytes).ok_or(UNKNOWN)?;
        let mut held = HELD.lock().map_err(|_| UNKNOWN)?;
        if bytes > 0 {
            let total = held.get_mut(&self.volume).ok_or(UNKNOWN)?;
            *total = total.checked_sub(bytes).ok_or(UNKNOWN)?;
            if *total == 0 {
                held.remove(&self.volume);
            }
        }
        self.remaining = left;
        Ok(())
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.written(self.remaining);
    }
}

#[cfg(test)]
mod tests;
