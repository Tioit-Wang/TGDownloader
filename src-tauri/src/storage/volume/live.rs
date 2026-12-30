//! A Worker retains its policy through Profile, not through a particular IPC client.
use super::{Error, Store, UNKNOWN};
use crate::storage::Result;
use rusqlite::{Connection, TransactionBehavior};
use std::{
    fs::{self, File},
    io::{self, Seek, Write},
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};

// Only held inside Store jobs. Register before spawning: even a save racing
// the handshake updates the same file. Never wait for IPC under this lock.
static ACTIVE: Mutex<Vec<Weak<Policy>>> = Mutex::new(Vec::new());

pub(crate) struct Policy {
    pub(crate) path: PathBuf,
    pub(crate) initial: u64,
    database: PathBuf,
    file: Option<File>,
}

impl Policy {
    fn file(&self) -> io::Result<&File> {
        let file = self.file.as_ref().ok_or(io::ErrorKind::NotFound)?;
        let meta = self.path.symlink_metadata()?;
        if !meta.is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let original = file.metadata()?;
            if meta.dev() != original.dev()
                || meta.ino() != original.ino()
                || meta.nlink() != 1
                || meta.mode() & 0o7777 != 0o600
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        Ok(file)
    }
}

impl Drop for Policy {
    fn drop(&mut self) {
        if self.file().is_ok() {
            self.file.take();
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn database(db: &Connection) -> Result<PathBuf> {
    let path: String = db.query_row(
        "SELECT file FROM pragma_database_list WHERE name='main'",
        [],
        |r| r.get(0),
    )?;
    fs::canonicalize(path).map_err(|_| Error::UnsafeSqlite)
}

pub(super) fn read(db: &Connection) -> Result<u64> {
    let n: i64 = db.query_row(
        "SELECT reserve_gib FROM volume_policy WHERE id=1",
        [],
        |r| r.get(0),
    )?;
    if !(1..=8192).contains(&n) {
        return Err(Error::StalePage);
    }
    Ok(n as u64)
}

fn write(mut file: &File, n: u64) -> io::Result<()> {
    file.rewind()?;
    file.set_len(0)?;
    file.write_all(n.to_string().as_bytes())?;
    file.sync_data()
}

pub(crate) fn register(store: &Store, home: PathBuf) -> super::Result<Arc<Policy>> {
    store
        .call(move |db| {
            let mut active = ACTIVE.lock().map_err(|_| Error::Closed)?;
            active.retain(|p| p.strong_count() != 0);
            let database = database(db)?;
            let initial = read(db)?;
            let mut bytes = [0; 16];
            getrandom::fill(&mut bytes).map_err(|_| Error::Closed)?;
            let path = home.join(format!(".reserve-{:032x}", u128::from_be_bytes(bytes)));
            let mut options = File::options();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                // Keep the sole writer open. No other writer, rename or deletion.
                options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
            }
            let file = options
                .create_new(true)
                .read(true)
                .write(true)
                .open(&path)
                .map_err(|_| Error::Closed)?;
            let policy = Arc::new(Policy {
                path,
                initial,
                database,
                file: Some(file),
            });
            policy
                .file()
                .and_then(|f| write(f, initial))
                .map_err(|_| Error::Closed)?;
            active.push(Arc::downgrade(&policy));
            Ok(policy)
        })
        .map_err(|_| UNKNOWN)
}

struct Locked<'a>(&'a File);
impl Drop for Locked<'_> {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(super) fn save(db: &mut Connection, n: u64) -> Result<u64> {
    let active = ACTIVE.lock().map_err(|_| Error::Closed)?;
    let database = database(db)?;
    let policies: Vec<_> = active
        .iter()
        .filter_map(Weak::upgrade)
        .filter(|p| p.database == database)
        .collect();
    let mut locks = Vec::new();
    for policy in &policies {
        let file = policy.file().map_err(|_| Error::Closed)?;
        file.lock().map_err(|_| Error::Closed)?;
        locks.push(Locked(file));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old = read(&tx)?;
    tx.execute(
        "UPDATE volume_policy SET reserve_gib=? WHERE id=1",
        [n as i64],
    )?;
    if read(&tx)? != n {
        return Err(Error::StalePage);
    }
    // Readers cannot observe intermediate digits or an uncommitted lower floor.
    let result = locks
        .iter()
        .try_for_each(|f| write(f.0, n).map_err(|_| Error::Closed))
        .and_then(|_| tx.commit().map_err(Error::from));
    if result.is_err() {
        for f in &locks {
            if write(f.0, old).is_err() {
                // Failed rollback must not leave a usable partial number.
                let _ = f.0.set_len(0);
            }
        }
    }
    result.map(|_| n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::volume::GIB;

    #[test]
    fn save_races_registration_and_reopens_isolated() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let path = home.join("tasks.db");
        let a = Store::open(&path).unwrap();
        let b = Store::open(&path).unwrap();
        let other = Store::open(&home.join("other.db")).unwrap();
        let isolated = register(&other, home.into()).unwrap();
        let first = register(&a, home.into()).unwrap();
        assert_eq!(first.initial, 5);
        b.volume_reserve(Some(8192)).unwrap();
        assert_eq!(fs::read(&first.path).unwrap(), b"8192");
        #[cfg(windows)]
        assert!(fs::write(&first.path, "1").is_err());
        let more = std::thread::scope(|s| {
            let writer = s.spawn(|| {
                for n in [5, 8192, 5, 789, 42] {
                    a.volume_reserve(Some(n)).unwrap();
                }
            });
            let more: Vec<_> = (0..6).map(|_| register(&b, home.into()).unwrap()).collect();
            writer.join().unwrap();
            more
        });
        drop((a, b));
        let db = Store::open(&path).unwrap();
        assert_eq!(db.volume_reserve(None), Ok(42 * GIB));
        assert_eq!(register(&db, home.into()).unwrap().initial, 42);
        for policy in &more {
            assert_ne!(policy.path, first.path);
            assert_eq!(fs::read(&policy.path).unwrap(), b"42");
        }
        assert_eq!(fs::read(&isolated.path).unwrap(), b"5");
        let file = first.path.clone();
        drop(first);
        assert!(!file.exists());
    }

    #[test]
    fn commit_failure_rolls_back_all_workers() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("tasks.db")).unwrap();
        let first = register(&db, tmp.path().into()).unwrap();
        let second = register(&db, tmp.path().into()).unwrap();
        db.volume_reserve(Some(8192)).unwrap();
        db.call(|db| {
            db.execute_batch("CREATE TABLE parent(id INTEGER PRIMARY KEY);
                CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
                CREATE TRIGGER fail_save AFTER UPDATE ON volume_policy BEGIN INSERT INTO child VALUES(1); END;")?;
            Ok(())
        }).unwrap();
        assert!(db.volume_reserve(Some(5)).is_err());
        assert_eq!(db.volume_reserve(None), Ok(8192 * GIB));
        for policy in [&first, &second] {
            assert_eq!(fs::read(&policy.path).unwrap(), b"8192");
        }
        db.call(|db| {
            db.execute_batch("DROP TRIGGER fail_save")?;
            Ok(())
        })
        .unwrap();
        db.volume_reserve(Some(5)).unwrap();
        assert_eq!(fs::read(&first.path).unwrap(), b"5");
        assert_eq!(fs::read(&second.path).unwrap(), b"5");
    }
}
