//! One engine and profile lease, with independently routed client inboxes.
//! An expired request invalidates the transport; IDs are never reused.
mod router;
use crate::profile::Profile;
use serde_json::{Value, json};
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::{Arc, Mutex};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::Child,
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{Duration, Instant},
};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::*;

const LIMIT: usize = 1048576;
// Shared with both the release and isolated-package probes.
const CAPS: &str = include_str!("ipc/capabilities.json");
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    Protocol,
    Identity,
    Timeout,
    Disconnected,
    Busy,
    InvalidRequest,
    Startup(String),
}
type Result<T> = std::result::Result<T, Failure>;
#[derive(Debug)]
pub struct Event {
    pub id: u64,
    pub kind: Kind,
    pub data: Value,
}
#[derive(Debug, PartialEq)]
pub enum Kind {
    Progress,
    Result,
    Error,
}

// Both Unix engine modes monitor their private stdin for EOF: a crashed GUI
// closes the only writer, cancelling login or draining outstanding IPC work.
// Linux additionally kills the engine even if it is stuck before the handshake.
#[cfg(unix)]
pub(crate) fn spawn_guarded(mut command: std::process::Command) -> io::Result<Child> {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
    #[cfg(target_os = "macos")]
    {
        command.spawn()
    }
    #[cfg(target_os = "linux")]
    {
        let parent = std::process::id() as libc::pid_t;
        // SAFETY: only raw system calls and errno access between fork and exec.
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(io::Error::from_raw_os_error(libc::ESRCH));
                }
                Ok(())
            });
        }
        // PDEATHSIG follows the spawning *thread*, not its process. A worker
        // shared by several views must survive the original blocking-pool task.
        type Launch = (std::process::Command, SyncSender<io::Result<Child>>);
        static LAUNCHER: std::sync::OnceLock<Option<mpsc::Sender<Launch>>> =
            std::sync::OnceLock::new();
        let launcher = LAUNCHER.get_or_init(|| {
            let (send, requests) = mpsc::channel::<Launch>();
            thread::Builder::new()
                .name("engine-launch".into())
                .spawn(move || {
                    for (mut command, reply) in requests {
                        if let Err(mpsc::SendError(Ok(mut child))) = reply.send(command.spawn()) {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                })
                .ok()?;
            Some(send)
        });
        let failed = || io::Error::other("engine launcher unavailable");
        let (reply, child) = mpsc::sync_channel(0);
        launcher
            .as_ref()
            .ok_or_else(failed)?
            .send((command, reply))
            .map_err(|_| failed())?;
        child.recv().map_err(|_| failed())?
    }
}

#[cfg(windows)]
pub fn supervise(child: &Child) -> io::Result<OwnedHandle> {
    // SAFETY: CreateJobObjectW yields an owned, non-inheritable handle. The
    // extended limit buffer and both handles remain valid for the calls.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

pub(crate) struct Process(pub(crate) Child, #[cfg(windows)] Option<OwnedHandle>);
impl Process {
    pub(crate) fn new(child: Child) -> io::Result<Self> {
        #[cfg(windows)]
        {
            let mut process = Self(child, None);
            process.1 = Some(supervise(&process.0)?);
            Ok(process)
        }
        #[cfg(unix)]
        {
            Ok(Self(child))
        }
    }
    fn stop(&mut self) {
        #[cfg(unix)]
        if matches!(self.0.try_wait(), Ok(None)) {
            // SAFETY: our still-unreaped child owns the dedicated process group.
            unsafe {
                libc::kill(-(self.0.id() as libc::pid_t), libc::SIGKILL);
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Transport {
    process: Mutex<Process>,
    _profile: Option<Profile>,
    tx: SyncSender<Vec<u8>>,
    router: router::Router,
    epoch: String,
}
pub struct Worker {
    core: Arc<Transport>,
    inbox: router::Inbox,
    rx: Receiver<Result<Event>>,
    pending: BTreeMap<u64, Instant>,
}
impl Worker {
    fn client(core: Arc<Transport>) -> Self {
        let (inbox, rx) = router::Inbox::new();
        Self {
            core,
            inbox,
            rx,
            pending: BTreeMap::new(),
        }
    }
    pub(crate) fn fork(&self) -> Self {
        Self::client(self.core.clone())
    }
    // Process identity for overlapping verified reads. Never log or expose to the webview.
    pub(crate) fn transport_epoch(&self) -> &str {
        &self.core.epoch
    }
    pub(crate) fn connected(&self) -> bool {
        self.core.router.failure().is_none()
    }
    fn abort(&self, error: Failure) {
        self.core.router.fail(error);
        if let Ok(mut p) = self.core.process.lock() {
            p.stop();
        }
    }
    fn bind(&mut self, profile: Profile) {
        Arc::get_mut(&mut self.core)
            .expect("bind before sharing")
            ._profile = Some(profile);
    }
    pub fn start(
        profile: Profile,
        exe: &Path,
        proxy: std::net::SocketAddr,
        root: &Path,
        user: u64,
        binding: &str,
        timeout: Duration,
    ) -> Result<Self> {
        let child = profile
            .worker(exe, proxy)
            .map_err(|_| Failure::Disconnected)?;
        let mut worker = Self::attach(child, root, user, binding, timeout)?;
        worker.bind(profile);
        Ok(worker)
    }
    fn attach(
        child: Child,
        root: &Path,
        user: u64,
        binding: &str,
        timeout: Duration,
    ) -> Result<Self> {
        let mut process = Process::new(child).map_err(|_| Failure::Disconnected)?;
        if user == 0
            || !root.is_absolute()
            || root.to_str().is_none()
            || !root.is_dir()
            || binding.len() != 64
            || !binding.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(Failure::InvalidRequest);
        }
        let mut input = process.0.stdin.take().ok_or(Failure::Disconnected)?;
        let mut output = BufReader::new(process.0.stdout.take().ok_or(Failure::Disconnected)?);
        let (tx, outbound) = mpsc::sync_channel::<Vec<u8>>(16);
        let router = router::Router::default();
        let errors = router.clone();
        thread::spawn(move || {
            for frame in outbound {
                if input.write_all(&frame).is_err() {
                    errors.fail(Failure::Disconnected);
                    break;
                }
            }
        });
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|_| Failure::Disconnected)?;
        let epoch = format!("{:032x}", u128::from_be_bytes(random));
        let expected = user.to_string();
        let (ready, hello) = mpsc::sync_channel(1);
        let reader = router.clone();
        let expected_epoch = epoch.clone();
        thread::spawn(move || {
            let mut pump = || -> Result<()> {
                let mut next = || validate_frame(read_frame(&mut output)?, &expected_epoch);
                ready.send(Ok(next()?)).map_err(|_| Failure::Disconnected)?;
                loop {
                    reader.route(next()?)?;
                }
            };
            if let Err(error) = pump() {
                let kind = match &error {
                    Failure::Protocol => 1,
                    Failure::Timeout => 2,
                    Failure::Disconnected => 3,
                    Failure::Startup(code) if code == "flood_wait" || code == "transport_flood" => {
                        4
                    }
                    Failure::Startup(_) => 5,
                    _ => 0,
                };
                crate::diagnostics::mark("engine-terminal", kind, 0);
                reader.fail(error.clone());
                let _ = ready.try_send(Err(error));
            }
        });
        let caps: Vec<&str> = serde_json::from_str(CAPS).map_err(|_| Failure::Protocol)?;
        write(
            &tx,
            json!({"v":2,"epoch":epoch,"root":root,"max_bytes":LIMIT,"require":caps,"expected_user_id":expected,"expected_binding":binding}),
        )?;
        let f = hello.recv_timeout(timeout).map_err(recv_failure)??;
        let d = &f["data"];
        if f["id"] != 0
            || f["event"] != "ready"
            || d["version"] != "0.7.0"
            || d["max_bytes"] != LIMIT
            || !d["capabilities"]
                .as_array()
                .is_some_and(|a| caps.iter().all(|s| a.iter().any(|v| v == *s)))
        {
            return Err(Failure::Protocol);
        }
        if d["identity"]["id"] != expected.as_str() || d["binding"] != binding {
            return Err(Failure::Identity);
        }
        Ok(Self::client(Arc::new(Transport {
            process: Mutex::new(process),
            _profile: None,
            tx,
            router,
            epoch,
        })))
    }
    pub fn send(&mut self, request: Value, timeout: Duration) -> Result<u64> {
        if self.pending.len() >= 16 || (self.pending.len() >= 15 && request["method"] != "cancel") {
            return Err(Failure::Busy);
        }
        if !matches!(
            request["method"].as_str(),
            Some(
                "status"
                    | "discovery_hints"
                    | "identity"
                    | "dialogs"
                    | "video_part"
                    | "media_cover"
                    | "cover_batch"
                    | "cover_dialog"
                    | "messages"
                    | "catalog_review"
                    | "catalog_counts"
                    | "album"
                    | "history"
                    | "download"
                    | "playback_cap"
                    | "cleanup"
                    | "permissions"
                    | "resolve_chat"
                    | "cancel"
            )
        ) {
            return Err(Failure::InvalidRequest);
        }
        if request["method"] == "cancel"
            && !request["target"]
                .as_u64()
                .is_some_and(|id| self.pending.contains_key(&id))
        {
            return Err(Failure::InvalidRequest);
        }
        let end = Instant::now()
            .checked_add(timeout)
            .ok_or(Failure::InvalidRequest)?;
        let mut args = request;
        let command = match args["method"].as_str() {
            Some("status") => json!({"op":"status"}),
            Some("discovery_hints") => json!({"op":"discovery_hints"}),
            Some("download" | "cancel" | "cleanup" | "playback_cap") => {
                let op = args["method"].take();
                args.as_object_mut().unwrap().remove("method");
                json!({"op":op,"args":args})
            }
            _ => json!({"op":"read","args":args}),
        };
        let id = self
            .core
            .router
            .submit(&self.core.tx, &self.core.epoch, command, &self.inbox)?;
        self.pending.insert(id, end);
        Ok(id)
    }
    pub fn cancel(&mut self, target: u64, timeout: Duration) -> Result<u64> {
        self.send(json!({"method":"cancel","target":target}), timeout)
    }
    pub fn receive(&mut self) -> Result<Event> {
        self.wait(None)?.ok_or(Failure::Timeout)
    }
    pub(crate) fn receive_slice(&mut self, wait: Duration) -> Result<Option<Event>> {
        self.wait(Some(wait))
    }
    fn wait(&mut self, slice: Option<Duration>) -> Result<Option<Event>> {
        let deadline = *self.pending.values().min().ok_or(Failure::InvalidRequest)?;
        let end = slice
            .and_then(|d| Instant::now().checked_add(d))
            .map_or(deadline, |t| t.min(deadline));
        match self.event(end) {
            Ok(e) => Ok(Some(e)),
            Err(Failure::Timeout) if Instant::now() < deadline && self.connected() => Ok(None),
            Err(e) => {
                self.abort(e.clone());
                Err(e)
            }
        }
    }
    fn event(&mut self, deadline: Instant) -> Result<Event> {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or(Failure::Timeout)?;
        let event = self.rx.recv_timeout(remaining).map_err(recv_failure)??;
        if !self.pending.contains_key(&event.id) {
            return Err(Failure::Protocol);
        }
        if event.kind == Kind::Progress {
            self.inbox.consumed();
        } else {
            self.pending.remove(&event.id);
        }
        Ok(event)
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        // An abandoned exchange (e.g. cancel acknowledgement timeout) cannot
        // be left writing files in a transport still retained by the player.
        if !self.pending.is_empty() && self.connected() {
            self.abort(Failure::Disconnected);
        }
    }
}
fn recv_failure(e: mpsc::RecvTimeoutError) -> Failure {
    match e {
        mpsc::RecvTimeoutError::Timeout => Failure::Timeout,
        _ => Failure::Disconnected,
    }
}
fn write(tx: &SyncSender<Vec<u8>>, v: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&v).map_err(|_| Failure::InvalidRequest)?;
    line.push(b'\n');
    if line.len() > LIMIT {
        return Err(Failure::InvalidRequest);
    }
    tx.try_send(line).map_err(|e| match e {
        mpsc::TrySendError::Full(_) => Failure::Busy,
        _ => Failure::Disconnected,
    })
}
fn validate_frame(f: Value, epoch: &str) -> Result<Value> {
    if f["ok"] == false
        && let Some(code) = f["error"]
            .as_str()
            .filter(|s| s.len() < 80 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
    {
        return Err(Failure::Startup(code.into()));
    }
    if f["v"] != 2 || f["epoch"] != epoch || f.get("data").is_none() {
        return Err(Failure::Protocol);
    }
    Ok(f)
}

fn read_frame(output: &mut impl BufRead) -> Result<Value> {
    let mut line = Vec::new();
    match output.take(LIMIT as u64).read_until(b'\n', &mut line) {
        Ok(0) | Err(_) => Err(Failure::Disconnected),
        Ok(_) if line.last() == Some(&b'\n') => {
            serde_json::from_slice(&line).map_err(|_| Failure::Protocol)
        }
        _ => Err(Failure::Protocol),
    }
}

#[cfg(test)]
pub(crate) mod tests;
