//! Files used by SQLite and the token vault belong to the effective user.
use std::{
    fs::{self, DirBuilder, Metadata, OpenOptions},
    io::{self, ErrorKind},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};

pub(super) fn owned(meta: &Metadata) -> bool {
    // SAFETY: geteuid takes no arguments and has no preconditions.
    meta.uid() == unsafe { libc::geteuid() }
}

fn unsafe_path() -> io::Error {
    ErrorKind::PermissionDenied.into()
}

/// Resolve system aliases (notably macOS /var), but never accept a symlink as
/// the profile itself. Do not chmod arbitrary existing user-selected paths.
pub(crate) fn directory(path: &Path, private: bool) -> io::Result<PathBuf> {
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(unsafe_path());
    }
    let leaf = path.file_name().ok_or_else(unsafe_path)?;
    let path = path.parent().ok_or_else(unsafe_path)?.join(leaf);
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)?;
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || !owned(&meta) || meta.mode() & (if private { 0o077 } else { 0o022 }) != 0 {
        return Err(unsafe_path());
    }
    let resolved = path.canonicalize()?;
    let actual = resolved.symlink_metadata()?;
    if (meta.dev(), meta.ino()) != (actual.dev(), actual.ino()) {
        return Err(unsafe_path());
    }
    for parent in resolved.ancestors().skip(1) {
        let meta = parent.symlink_metadata()?;
        // Sticky system temporary directories prevent other users replacing
        // our entry. An untrusted owner can replace it even with the sticky bit.
        if !meta.is_dir()
            || (!owned(&meta) && meta.uid() != 0)
            || (meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0)
        {
            return Err(unsafe_path());
        }
    }
    Ok(resolved)
}

pub(crate) fn database(path: &Path, create: bool) -> io::Result<PathBuf> {
    let parent = directory(path.parent().ok_or_else(unsafe_path)?, false)?;
    let path = parent.join(path.file_name().ok_or_else(unsafe_path)?);
    if path.to_str().is_none() {
        return Err(unsafe_path());
    }
    // Closing a second descriptor to an existing database could release the
    // process's SQLite locks. Only open a descriptor here for exclusive creation.
    if create {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(_) => (),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e),
        }
    }
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        match fs::symlink_metadata(name) {
            Ok(meta)
                if meta.is_file()
                    && owned(&meta)
                    && meta.nlink() == 1
                    && meta.mode() & 0o022 == 0 =>
            {
                ()
            }
            Ok(_) => return Err(unsafe_path()),
            Err(e) if !suffix.is_empty() && e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    Ok(path)
}

#[test]
fn database_rejects_links_and_creates_private_files() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("db");
    database(&db, true).unwrap();
    assert_eq!(db.metadata().unwrap().mode() & 0o777, 0o600);
    let alias = temp.path().join("link");
    symlink(&db, &alias).unwrap();
    assert!(database(&alias, true).is_err());
    symlink(&db, temp.path().join("db-wal")).unwrap();
    assert!(database(&db, false).is_err());
    fs::remove_file(temp.path().join("db-wal")).unwrap();
    fs::hard_link(&db, temp.path().join("copy")).unwrap();
    assert!(database(&db, false).is_err());
}
