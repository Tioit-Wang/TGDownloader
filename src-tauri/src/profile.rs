//! A slot owns its engine home. Each login attempt gets its own home and vault.
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::{fs::MetadataExt, process::CommandExt};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read},
    num::NonZeroU64,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Arc,
};

#[cfg(windows)]
const REPARSE: u32 = 0x400;
#[cfg(windows)]
const NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
pub(crate) const SESSION: &str = "grammers.dpapi";
#[cfg(unix)]
pub(crate) const SESSION: &str = "grammers.vault";
const ACCOUNT: &str = ".telegram_media_downloader/default";
#[cfg(unix)]
const KEY: &str = "profile.key";

fn reject() -> io::Error {
    io::Error::new(ErrorKind::PermissionDenied, "unsafe engine profile")
}

#[cfg(unix)]
fn directory(path: &Path) -> io::Result<()> {
    if crate::storage::unix::directory(path, true)? != path
        || path.symlink_metadata()?.mode() & 0o7777 != 0o700
    {
        return Err(reject());
    }
    Ok(())
}

#[cfg(unix)]
fn check_private(meta: &fs::Metadata) -> io::Result<()> {
    // SAFETY: geteuid has no arguments or preconditions.
    if !meta.is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.nlink() != 1
        || meta.mode() & 0o7777 != 0o600
    {
        return Err(reject());
    }
    Ok(())
}

#[cfg(unix)]
fn check_file(path: &Path) -> io::Result<()> {
    check_private(&path.symlink_metadata()?)
}

fn open_private(path: &Path) -> io::Result<File> {
    check_file(path)?;
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.read(true).open(path)?;
    #[cfg(unix)]
    check_private(&file.metadata()?)?;
    Ok(file)
}

#[cfg(windows)]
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

#[cfg(windows)]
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

fn is_cache(name: &str) -> bool {
    if let Some(slot) = name.strip_prefix(".preview-v1-") {
        return slot.len() == 3
            && slot.bytes().all(|b| b.is_ascii_hexdigit())
            && u16::from_str_radix(slot, 16).is_ok_and(|n| n < 512);
    }
    let Some((prefix, nonce)) = name.strip_suffix(".tmp").and_then(|n| n.rsplit_once('.')) else {
        return false;
    };
    matches!(
        prefix,
        "grammers-peers.dpapi" | "grammers-media.dpapi" | "grammers-salts.dpapi"
    ) && nonce.len() == 16
        && nonce.bytes().all(|b| b.is_ascii_hexdigit())
}

// A fork can keep the same open file description alive until exec, even with
// CLOEXEC. Unlock explicitly when the last profile (including login stages) drops.
struct ProfileLease(File);

impl Drop for ProfileLease {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub struct Profile {
    home: PathBuf,
    tuning: Tuning,
    reserve: Option<Arc<crate::storage::volume::live::Policy>>,
    lease: Arc<ProfileLease>,
}

impl Profile {
    /// `data` is the application's local data directory, never a user-selected download path.
    /// Slot IDs are app-local, independent of the Telegram identity checked at handshake.
    pub fn acquire(data: &Path, slot: NonZeroU64) -> io::Result<Self> {
        if !data.is_absolute() {
            return Err(reject());
        }
        #[cfg(windows)]
        {
            fs::create_dir_all(data)?;
            directory(data)?;
        }
        #[cfg(unix)]
        let data = {
            // Avoid creating directories below a caller-supplied symlink. macOS
            // exposes its system temporary directories through these two aliases.
            let normalized: PathBuf = data.components().collect();
            for part in normalized.ancestors() {
                #[cfg(target_os = "macos")]
                if part == Path::new("/var") || part == Path::new("/tmp") {
                    continue;
                }
                match part.symlink_metadata() {
                    Ok(m) if !m.is_dir() => return Err(reject()),
                    Ok(_) => (),
                    Err(e) if e.kind() == ErrorKind::NotFound => (),
                    Err(e) => return Err(e),
                }
            }
            crate::storage::unix::directory(&normalized, false)?
        };
        let base = data.join("engine-v1");
        directory(&base)?;
        let lock = base.join("active.lock");
        match lock.symlink_metadata() {
            Ok(_) => check_file(&lock)?,
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let lease = options
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock)?;
        #[cfg(unix)]
        check_private(&lease.metadata()?)?;
        check_file(&lock)?;
        lease.try_lock().map_err(io::Error::from)?;
        let lease = Arc::new(ProfileLease(lease));
        let home = base.join(slot.to_string());
        directory(&home)?;
        let profile = Self {
            home,
            tuning: Tuning::default(),
            reserve: None,
            lease,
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
            let entry = entry?;
            if entry.file_name() == ".preview-v2" {
                directory(&entry.path())?;
            } else {
                check_file(&entry.path())?;
            }
        }
        Ok(())
    }

    // After an abrupt GUI exit the engine may still be draining its stdin EOF.
    // Never exchange its profile or delete its files while it owns client.lock.
    #[cfg(unix)]
    fn client_guard(&self) -> io::Result<Option<File>> {
        match open_private(&self.home.join(ACCOUNT).join("client.lock")) {
            Ok(file) => {
                file.try_lock().map_err(io::Error::from)?;
                Ok(Some(file))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    // Check for conflicting files before prompting the user for credentials,
    // not just at publication after the engine has committed a login.
    pub(crate) fn login_available(&self) -> io::Result<bool> {
        #[cfg(windows)]
        {
            Ok(self.session_digest()?.is_none())
        }
        #[cfg(unix)]
        {
            self.validate()?;
            let _guard = self.client_guard()?;
            for entry in fs::read_dir(self.home.join(ACCOUNT))? {
                if !matches!(
                    entry?.file_name().to_str(),
                    Some("client.lock" | "grammers-cooldown-ms" | "grammers-cooldown-ms.pending")
                ) {
                    return Ok(false);
                }
            }
            Ok(true)
        }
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
            #[cfg(windows)]
            fs::create_dir(&home)?;
            #[cfg(unix)]
            fs::DirBuilder::new().mode(0o700).create(&home)?;
        }
        let stage = Self {
            home,
            tuning: self.tuning,
            reserve: None,
            lease: Arc::clone(&self.lease),
        };
        stage.validate()?;
        Ok(stage)
    }

    fn session(&self) -> PathBuf {
        self.home.join(ACCOUNT).join(SESSION)
    }

    pub(crate) fn session_digest(&self) -> io::Result<Option<Vec<u8>>> {
        use sha2::{Digest, Sha256};
        self.validate()?;
        let mut file = match open_private(&self.session()) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            status => status?,
        };
        let mut hasher = Sha256::new();
        #[cfg(unix)]
        {
            let mut key = open_private(&self.home.join(ACCOUNT).join(KEY))?;
            if key.metadata()?.len() != 32 {
                return Err(ErrorKind::InvalidData.into());
            }
            let mut bytes = [0; 32];
            key.read_exact(&mut bytes)?;
            hasher.update(bytes);
        }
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
        match (stage.session_digest()?, self.session_digest()?) {
            // Crash after the move, before the transaction committed.
            (None, Some(saved)) if saved == digest => return Ok(()),
            (Some(saved), None) if saved == digest => (),
            _ => return Err(reject()),
        }
        self.publish(stage)?;
        if self.session_digest()?.as_deref() != Some(digest) {
            return Err(reject());
        }
        Ok(())
    }

    #[cfg(windows)]
    fn publish(&self, stage: &Self) -> io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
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

    #[cfg(unix)]
    fn publish(&self, stage: &Self) -> io::Result<()> {
        use std::os::fd::AsRawFd;
        let parent = |p: &Self| {
            OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(p.home.join(".telegram_media_downloader"))
        };
        let src = parent(stage)?;
        let dst = parent(self)?;
        let live = self.home.join(ACCOUNT);
        let staged = stage.home.join(ACCOUNT);
        let _live_lock = self.client_guard()?;
        let _stage_lock = stage.client_guard()?;
        // Only move the engine's known files. A previous logout may have left
        // its lock and cooldown; carry the latter forward without resetting it.
        for entry in fs::read_dir(&staged)? {
            let entry = entry?;
            match entry.file_name().to_str() {
                Some(SESSION | KEY | "client.lock") => (),
                Some("grammers-cooldown-ms" | "grammers-cooldown-ms.pending") => {
                    // Retry after a partial copy; the original is still live.
                    check_file(&live.join(entry.file_name()))?;
                    fs::remove_file(entry.path())?;
                }
                _ => return Err(reject()),
            }
        }
        for entry in fs::read_dir(&live)? {
            let entry = entry?;
            match entry.file_name().to_str() {
                Some("client.lock") => (),
                Some("grammers-cooldown-ms" | "grammers-cooldown-ms.pending") => {
                    let mut input = open_private(&entry.path())?.take(22);
                    let mut output = OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .mode(0o600)
                        .open(staged.join(entry.file_name()))?;
                    if io::copy(&mut input, &mut output)? > 21 {
                        return Err(reject());
                    }
                    output.sync_all()?;
                }
                _ => return Err(reject()),
            }
        }
        File::open(&staged)?.sync_all()?;
        // Atomically exchange both vault files together. Both parents are held
        // by descriptor and the exclusive lease covers checks through DB commit.
        // SAFETY: valid directory descriptors and static NUL-terminated basenames.
        let name = c"default".as_ptr();
        #[cfg(target_os = "linux")]
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                src.as_raw_fd(),
                name,
                dst.as_raw_fd(),
                name,
                libc::RENAME_EXCHANGE,
            )
        };
        #[cfg(target_os = "macos")]
        let rc = unsafe {
            libc::renameatx_np(
                src.as_raw_fd(),
                name,
                dst.as_raw_fd(),
                name,
                libc::RENAME_SWAP,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        dst.sync_all()?;
        src.sync_all()
    }

    pub(crate) fn tidy_stage(&self) {
        // Best effort only: never recursively delete unknown files.
        let parent = self.home.join(".telegram_media_downloader");
        let dir = parent.join("default");
        let lock = dir.join("client.lock");
        if self.validate().is_err() {
            return;
        }
        #[cfg(unix)]
        let Ok(_guard) = self.client_guard() else {
            return;
        };
        #[cfg(unix)]
        if self
            .session()
            .symlink_metadata()
            .is_err_and(|e| e.kind() == ErrorKind::NotFound)
        {
            for name in [KEY, "grammers-cooldown-ms", "grammers-cooldown-ms.pending"] {
                let _ = remove_private(&dir.join(name));
            }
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
        #[cfg(unix)]
        let _guard = self.client_guard()?;
        let dir = self.home.join(ACCOUNT);
        // Keep the platform cooldown and never touch a download path.
        for name in [
            SESSION,
            #[cfg(unix)]
            KEY,
            "grammers-peers.dpapi",
            "grammers-media.dpapi",
            "grammers-salts.dpapi",
        ] {
            remove_private(&dir.join(name))?;
        }
        // Only remove engine-owned block names, never follow a redirected directory.
        let blocks = dir.join(".preview-v2");
        if blocks.try_exists()? {
            directory(&blocks)?;
            for entry in fs::read_dir(&blocks)? {
                let entry = entry?;
                if entry.file_name().to_str().is_some_and(|name| {
                    let id = name.strip_suffix(".pending").unwrap_or(name);
                    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
                }) {
                    remove_private(&entry.path())?;
                }
            }
            fs::remove_dir(&blocks)?;
        }
        // Include bounded preview slots and interrupted engine cache writes.
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if entry.file_name().to_str().is_some_and(is_cache) {
                remove_private(&entry.path())?;
            }
        }
        #[cfg(unix)]
        File::open(dir)?.sync_all()?;
        Ok(())
    }

    fn spawn(&self, exe: &Path, args: &[&str]) -> io::Result<Child> {
        if !exe.is_absolute() {
            return Err(reject());
        }
        self.validate()?;
        let mut command = Command::new(exe);
        #[cfg(windows)]
        command
            .creation_flags(NO_WINDOW)
            .env_remove("TMD_PROFILE_DIR")
            .env_remove("TMD_KEY_FILE");
        #[cfg(unix)]
        {
            let account = self.home.join(ACCOUNT);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("TMPDIR", &self.home)
                .env("TMD_PROFILE_DIR", &account)
                .env("TMD_KEY_FILE", account.join(KEY));
        }
        command.env_remove("TGD_RESERVE_FILE");
        if let Some(policy) = &self.reserve {
            command.env("TGD_RESERVE_FILE", &policy.path);
        }
        command
            .current_dir(&self.home)
            .env("USERPROFILE", &self.home)
            .env("HOME", &self.home)
            .env(
                "TGD_RESERVE_GIB",
                self.reserve.as_ref().map_or(5, |p| p.initial).to_string(),
            )
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .env("TGD_NET_PIPE", "1")
            .stderr(Stdio::piped());
        #[cfg(windows)]
        let mut child = command.spawn()?;
        #[cfg(unix)]
        let mut child = crate::ipc::spawn_guarded(command)?;
        crate::network::attach(&mut child);
        Ok(child)
    }

    pub fn login(&self, exe: &Path) -> io::Result<Child> {
        self.spawn(exe, &["--login"])
    }

    pub(crate) fn with_reserve(mut self, db: &crate::storage::Store) -> Result<Self, &'static str> {
        self.reserve = Some(crate::storage::volume::live::register(
            db,
            self.home.clone(),
        )?);
        Ok(self)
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

fn remove_private(path: &Path) -> io::Result<()> {
    match check_file(path) {
        Ok(()) => fs::remove_file(path),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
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

#[cfg(unix)]
#[test]
fn active_lock_follows_profiles_not_inherited_descriptors() {
    let tmp = tempfile::tempdir().unwrap();
    let acquire = || Profile::acquire(tmp.path(), NonZeroU64::MIN);
    let profile = acquire().unwrap();
    // dup shares the open file description just like a descriptor across fork.
    let inherited = profile.lease.0.try_clone().unwrap();
    let stage = profile.login_stage(&"a".repeat(32), true).unwrap();
    drop(profile);
    assert!(matches!(acquire(), Err(e) if e.kind() == ErrorKind::WouldBlock));
    drop(stage);
    let _next = acquire().unwrap();
    drop(inherited);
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

#[test]
#[ignore = "requires a pinned engine main test binary and 5–8192 GiB free in test temp"]
fn live_profile_engine() {
    use std::io::{BufRead, BufReader, Write};
    let exe = PathBuf::from(std::env::var_os("TGD_TEST_ENGINE_MAIN").unwrap());
    let tmp = tempfile::tempdir().unwrap();
    let db = crate::storage::Store::open(&tmp.path().join("tasks.db")).unwrap();
    let profile = Profile::acquire(tmp.path(), NonZeroU64::MIN)
        .unwrap()
        .with_reserve(&db)
        .unwrap();
    let mut child = profile
        .spawn(
            &exe,
            &[
                "--exact",
                "queue::reserve_process::live_reserve_across_blocks",
                "--nocapture",
                "live-profile-driver",
            ],
        )
        .unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
    for n in [5, 8192, 5] {
        db.volume_reserve(Some(n)).unwrap();
        writeln!(child.stdin.as_mut().unwrap(), "block").unwrap();
        assert!(
            out.by_ref()
                .any(|line| line.unwrap().ends_with("live-block-ok"))
        );
    }
    assert!(child.wait().unwrap().success());
    assert_eq!(
        fs::read(profile.home.join("live-test-output")).unwrap(),
        b"xx"
    );
}
