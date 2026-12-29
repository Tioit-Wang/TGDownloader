//! Windows tdl-rust 0.7.0 resolves its account relative to USERPROFILE, not TMD_PROFILE_DIR.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read},
    num::NonZeroU64,
    os::windows::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};

const REPARSE: u32 = 0x400;
const NO_WINDOW: u32 = 0x08000000;

fn reject() -> io::Error {
    io::Error::new(ErrorKind::PermissionDenied, "unsafe engine profile")
}

fn directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Ok(()) => (),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || meta.file_attributes() & REPARSE != 0 {
        return Err(reject());
    }
    Ok(())
}

fn check_file(path: &Path) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.file_attributes() & REPARSE != 0 {
        return Err(reject());
    }
    // The metadata must come from the handle for the Windows link count.
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let file = File::open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the live file owns this handle; info is a writable output buffer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.nNumberOfLinks != 1 {
        return Err(reject());
    }
    Ok(())
}

pub struct Profile {
    home: PathBuf,
    tuning: Tuning,
    _lease: File,
}

impl Profile {
    /// `data` is the application's local data directory, never a user-selected download path.
    /// Slot IDs are app-local, independent of the Telegram identity checked at handshake.
    pub fn acquire(data: &Path, slot: NonZeroU64) -> io::Result<Self> {
        if !data.is_absolute() {
            return Err(reject());
        }
        fs::create_dir_all(data)?;
        directory(data)?;
        let base = data.join("engine-v1");
        directory(&base)?;
        let lock = base.join("active.lock");
        match lock.symlink_metadata() {
            Ok(_) => check_file(&lock)?,
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let lease = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock)?;
        check_file(&lock)?;
        lease.try_lock().map_err(io::Error::from)?;
        let home = base.join(slot.to_string());
        directory(&home)?;
        let profile = Self {
            home,
            tuning: Tuning::default(),
            _lease: lease,
        };
        profile.validate()?;
        Ok(profile)
    }

    fn validate(&self) -> io::Result<()> {
        directory(&self.home)?;
        let parent = self.home.join(".telegram_media_downloader");
        directory(&parent)?;
        let account = parent.join("default");
        directory(&account)?;
        for entry in fs::read_dir(account)? {
            check_file(&entry?.path())?;
        }
        Ok(())
    }

    // Interactive login never writes to the worker's profile. Even an interrupted
    // commit without a saved/binding frame can only leave a file in this attempt.
    pub(crate) fn login_stage(&self, attempt: &str, create: bool) -> io::Result<Self> {
        if attempt.len() != 32 || !attempt.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(reject());
        }
        self.validate()?;
        let home = self.home.join(format!("login-{attempt}"));
        if create {
            fs::create_dir(&home)?;
        }
        let stage = Self {
            home,
            tuning: self.tuning,
            _lease: self._lease.try_clone()?,
        };
        stage.validate()?;
        Ok(stage)
    }

    fn session(&self) -> PathBuf {
        self.home
            .join(".telegram_media_downloader/default/grammers.dpapi")
    }

    pub(crate) fn session_digest(&self) -> io::Result<Option<Vec<u8>>> {
        use sha2::{Digest, Sha256};
        self.validate()?;
        let path = self.session();
        match check_file(&path) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            status => status?,
        }
        let mut hasher = Sha256::new();
        let mut file = File::open(path)?;
        let mut chunk = [0; 8192];
        let mut count = file.read(&mut chunk)?;
        if count == 0 {
            return Err(reject());
        }
        while count > 0 {
            hasher.update(&chunk[..count]);
            count = file.read(&mut chunk)?;
        }
        Ok(Some(hasher.finalize().to_vec()))
    }

    pub(crate) fn install_session(&self, stage: &Self, digest: &[u8]) -> io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
        match (stage.session_digest()?, self.session_digest()?) {
            // Crash after the move, before the transaction committed.
            (None, Some(saved)) if saved == digest => return Ok(()),
            (Some(saved), None) if saved == digest => (),
            _ => return Err(reject()),
        }
        let wide = |path: PathBuf| {
            path.as_os_str()
                .encode_wide()
                .chain([0])
                .collect::<Vec<_>>()
        };
        let from = wide(stage.session());
        let to = wide(self.session());
        // SAFETY: live NUL-terminated paths. Deliberately no REPLACE_EXISTING.
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(crate) fn tidy_stage(&self) {
        // Best effort only: never recursively delete unknown files.
        let parent = self.home.join(".telegram_media_downloader");
        let dir = parent.join("default");
        let lock = dir.join("client.lock");
        if self.validate().is_err() {
            return;
        }
        if check_file(&lock).is_ok() {
            let _ = fs::remove_file(lock);
        }
        let _ = fs::remove_dir(dir);
        let _ = fs::remove_dir(parent);
        let _ = fs::remove_dir(&self.home);
    }

    pub(crate) fn forget_login(&self) -> io::Result<()> {
        self.validate()?;
        let dir = self.home.join(".telegram_media_downloader/default");
        // Keep the platform cooldown and never touch a download path.
        for name in [
            "grammers.dpapi",
            "grammers-peers.dpapi",
            "grammers-media.dpapi",
            "grammers-salts.dpapi",
        ] {
            let path = dir.join(name);
            match check_file(&path) {
                Ok(()) => fs::remove_file(path)?,
                Err(e) if e.kind() == ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn spawn(&self, exe: &Path, args: &[&str]) -> io::Result<Child> {
        if !exe.is_absolute() {
            return Err(reject());
        }
        self.validate()?;
        Command::new(exe)
            .creation_flags(NO_WINDOW)
            .current_dir(&self.home)
            .env("USERPROFILE", &self.home)
            .env("HOME", &self.home)
            .env_remove("TMD_PROFILE_DIR")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
    }

    pub fn login(&self, exe: &Path) -> io::Result<Child> {
        self.spawn(exe, &["--login"])
    }

    pub(crate) fn tuned(mut self, tuning: Tuning) -> Self {
        self.tuning = tuning;
        self
    }
    pub fn worker(&self, exe: &Path, proxy: std::net::SocketAddr) -> io::Result<Child> {
        if proxy.port() == 0 || proxy.ip().is_unspecified() {
            return Err(io::Error::new(ErrorKind::InvalidInput, "proxy required"));
        }
        self.spawn(
            exe,
            &[
                "--user",
                "--proxy",
                &format!("socks5://{proxy}"),
                "--connections",
                &self.tuning.connections.to_string(),
                "--bytes-per-second",
                &self.tuning.bps.to_string(),
            ],
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Tuning {
    connections: u32,
    bps: u32,
}
impl Default for Tuning {
    fn default() -> Self {
        Self {
            connections: 4,
            bps: 10_000_000,
        }
    }
}
impl Tuning {
    pub(crate) fn new(connections: u32, bps: u32) -> Result<Self, &'static str> {
        if !(1..=8).contains(&connections) || (bps != 0 && !(100_000..=100_000_000).contains(&bps))
        {
            return Err("引擎连接数或限速超出范围");
        }
        Ok(Self { connections, bps })
    }
}
#[test]
fn tuning_bounds_and_defaults() {
    assert_eq!(Tuning::new(4, 10_000_000), Ok(Tuning::default()));
    assert_eq!(Tuning::new(4, 0).unwrap().bps, 0);
    for (n, b) in [(1, 0), (8, 0), (1, 100_000), (8, 100_000_000), (8, 100_000)] {
        assert!(Tuning::new(n, b).is_ok())
    }
    for (n, b) in [
        (0, 0),
        (9, 0),
        (0, 100_000),
        (9, 100_000),
        (1, 1),
        (1, 99_999),
        (1, 100_000_001),
    ] {
        assert!(Tuning::new(n, b).is_err())
    }
}
