//! Account-local immutable binary previews. No age, count or size eviction.
pub(super) const SCHEMA: &str = "
CREATE TABLE preview_root(account INTEGER PRIMARY KEY, path TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE preview_blob(account INTEGER NOT NULL, digest TEXT NOT NULL, filename TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(account,digest), UNIQUE(filename));
CREATE TABLE preview_ref(account INTEGER NOT NULL, peer TEXT NOT NULL, resource TEXT NOT NULL, category TEXT NOT NULL, variant TEXT NOT NULL, digest TEXT NOT NULL, valid_start INTEGER NOT NULL, PRIMARY KEY(account,peer,resource,category,variant), FOREIGN KEY(account,digest) REFERENCES preview_blob(account,digest));
CREATE INDEX preview_references ON preview_ref(account,digest);
";

use super::{
    Error, Store,
    volume::{self, Lease, Result},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

const IO: &str = "缓存目录不可用、文件损坏或与下载目录重叠";
const STALE: &str = "账号、缓存目录或引用已改变，请刷新后重试";
const INVALID: &str = "缓存参数无效";
const KINDS: [&str; 2] = ["photo", "cover"];
mod playback;
pub(crate) use playback::{PLAYBACK_SCHEMA, observe_playback};
// The app owns one Store per profile. Never hold a SQLite transaction over
// Lease calls (the volume policy uses the same Store worker).
static OPERATIONS: Mutex<()> = Mutex::new(());
static READERS: LazyLock<Mutex<HashMap<PathBuf, usize>>> = LazyLock::new(Default::default);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Key {
    pub peer: String,
    pub resource: String,
    pub category: String,
    pub variant: String,
}
impl Key {
    fn validate(&self) -> Result<()> {
        if !(self.peer == "local"
            || self
                .peer
                .parse::<i64>()
                .is_ok_and(|id| id != 0 && id.to_string() == self.peer))
            || !KINDS.contains(&self.category.as_str())
            || self.resource.is_empty()
            || self.variant.is_empty()
        {
            return Err(INVALID);
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize)]
struct Blob {
    digest: String,
    filename: String,
    bytes: u64,
}
fn nonnegative(row: &rusqlite::Row, index: usize) -> rusqlite::Result<u64> {
    let n: i64 = row.get(index)?;
    u64::try_from(n).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, n))
}
impl Blob {
    fn row(r: &rusqlite::Row) -> rusqlite::Result<Self> {
        Ok(Self {
            digest: r.get(0)?,
            filename: r.get(1)?,
            bytes: nonnegative(r, 2)?,
        })
    }
    fn path(&self, dir: &Path) -> Result<PathBuf> {
        let name = self.filename.strip_suffix(".bin").ok_or(IO)?;
        if name.len() != 32 || !name.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(IO);
        }
        let p = dir.join(&self.filename);
        if !p
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == self.bytes)
            || p.canonicalize().map_err(|_| IO)? != p
        {
            return Err(IO);
        }
        Ok(p)
    }
    fn verify(&self, dir: &Path) -> Result<PathBuf> {
        self.verify_with(dir, || Ok(()))
    }
    fn verify_with(&self, dir: &Path, check: impl Fn() -> Result<()>) -> Result<PathBuf> {
        let path = self.path(dir)?;
        let mut file = File::open(&path).map_err(|_| IO)?;
        let mut hash = Sha256::new();
        let mut buf = [0; 65536];
        loop {
            check()?;
            let n = file.read(&mut buf).map_err(|_| IO)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        if hex(&hash.finalize()) != self.digest {
            return Err(IO);
        }
        Ok(path)
    }
}
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut s, b| {
        write!(s, "{b:02x}").unwrap();
        s
    })
}
fn random() -> Result<String> {
    let mut b = [0; 16];
    getrandom::fill(&mut b).map_err(|_| IO)?;
    Ok(hex(&b))
}
fn generation(db: &Connection, id: i64) -> super::Result<i64> {
    Ok(db.query_row("SELECT generation FROM login_generation WHERE EXISTS(SELECT 1 FROM active_accounts WHERE id=?) AND (SELECT count(*) FROM active_accounts)=1",[id],|r|r.get(0))?)
}

pub struct Cache {
    db: Arc<Store>,
    id: i64,
    epoch: i64,
    base: PathBuf,
    download: PathBuf,
    #[cfg(test)]
    probe: Option<fn(&Path) -> Result<(String, u64)>>,
}
#[derive(Clone)]
struct Root {
    dir: PathBuf,
    rev: i64,
}
impl Cache {
    pub fn open(db: Arc<Store>, id: i64, base: PathBuf, download: PathBuf) -> Result<Self> {
        let epoch = db.call(move |c| generation(c, id)).map_err(|_| STALE)?;
        Ok(Self {
            db,
            id,
            epoch,
            base,
            download,
            #[cfg(test)]
            probe: None,
        })
    }
    fn query<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection, i64) -> super::Result<T> + Send + 'static,
    ) -> Result<T> {
        let (id, epoch) = (self.id, self.epoch);
        self.db
            .call(move |db| {
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                if generation(&tx, id)? != epoch {
                    return Err(Error::WrongAccount);
                }
                let result = work(&tx, id)?;
                tx.commit()?;
                Ok(result)
            })
            .map_err(|_| STALE)
    }
    fn update(
        &self,
        root: &Root,
        work: impl FnOnce(&Connection, i64) -> super::Result<()> + Send + 'static,
    ) -> Result<()> {
        let rev = root.rev;
        self.query(move |db, id| {
            if db.execute(
                "UPDATE preview_root SET revision=revision+1 WHERE account=? AND revision=?",
                (id, rev),
            )? != 1
            {
                return Err(Error::StalePage);
            }
            work(db, id)
        })
    }
    fn lease(&self, target: &Path, bytes: u64) -> Result<Lease> {
        #[cfg(test)]
        if let Some(p) = self.probe {
            return Lease::with_probe(&self.db, target, bytes, p).map(|x| x.0);
        }
        Lease::acquire(&self.db, target, bytes).map(|x| x.0)
    }
    fn isolated(&self, dir: &Path) -> Result<()> {
        if !dir.is_absolute() || dir.canonicalize().map_err(|_| IO)? != dir || !dir.is_dir() {
            return Err(IO);
        }
        if dir.starts_with(self.base.canonicalize().map_err(|_| IO)?.join("engine-v1")) {
            return Err(IO);
        }
        let mut paths=self.query(|db,_|{let mut q=db.prepare("SELECT root FROM catalog_roots UNION SELECT root FROM catalog_files UNION SELECT root FROM tasks WHERE root IS NOT NULL UNION SELECT root FROM subscriptions UNION SELECT path FROM receipts UNION SELECT path FROM file_owners")?;Ok(q.query_map([],|r|r.get::<_,String>(0))?.map(|r|r.map(PathBuf::from)).collect::<rusqlite::Result<Vec<_>>>()?)})?;
        paths.push(self.download.canonicalize().map_err(|_| IO)?);
        for p in paths {
            let p = p.canonicalize().unwrap_or(p);
            if p.starts_with(dir) || dir.starts_with(p) {
                return Err(IO);
            }
        }
        Ok(())
    }
    fn fresh(&self, parent: &Path) -> Result<PathBuf> {
        if !parent.is_absolute() {
            return Err(IO);
        }
        let parent = parent.canonicalize().map_err(|_| IO)?;
        if parent.starts_with(self.base.canonicalize().map_err(|_| IO)?.join("engine-v1")) {
            return Err(IO);
        }
        let path = parent.join(format!("preview-{}", random()?));
        let _lease = self.lease(&parent, 0)?;
        if parent.starts_with(self.download.canonicalize().map_err(|_| IO)?) {
            return Err(IO);
        }
        let builder = &mut fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).map_err(|_| IO)?;
        self.isolated(&path)?;
        Ok(path)
    }
    fn root(&self) -> Result<Root> {
        let found = self.query(|db, id| {
            Ok(db
                .query_row(
                    "SELECT path,revision FROM preview_root WHERE account=?",
                    [id],
                    |r| {
                        Ok(Root {
                            dir: PathBuf::from(r.get::<_, String>(0)?),
                            rev: r.get(1)?,
                        })
                    },
                )
                .optional()?)
        })?;
        if let Some(root) = found {
            self.isolated(&root.dir)?;
            return Ok(root);
        }
        let dir = self.fresh(&self.base)?;
        let text = dir.to_str().ok_or(IO)?.to_owned();
        self.query(move |db, id| {
            db.execute(
                "INSERT INTO preview_root(account,path) VALUES(?,?)",
                (id, text),
            )?;
            Ok(())
        })?;
        Ok(Root { dir, rev: 0 })
    }
    // create_new + a random private name: the SQLite commit is the sole
    // publication point. Failed copies cannot overwrite any published file.
    fn stage(
        &self,
        dir: &Path,
        blob: &Blob,
        mut input: impl Read,
        lease: &mut Lease,
        progress: impl Fn(u64) -> Result<()>,
    ) -> Result<()> {
        let path = dir.join(&blob.filename);
        lease.check(&self.db, 0)?;
        let mut out = File::create_new(&path).map_err(|_| IO)?;
        let result = (|| {
            let mut buf = [0; 131072];
            loop {
                let n = input.read(&mut buf).map_err(|_| IO)?;
                if n == 0 {
                    break;
                }
                lease.check(&self.db, n as u64)?;
                out.write_all(&buf[..n]).map_err(|_| IO)?;
                lease.written(n as u64)?;
                progress(n as u64)?;
            }
            out.sync_all().map_err(|_| IO)?;
            drop(out);
            blob.verify_with(dir, || progress(0))?;
            Ok(())
        })();
        if result.is_err() && dir.canonicalize().as_deref().ok() == Some(dir) {
            let _ = fs::remove_file(path);
        }
        result
    }
    pub fn put(&self, key: Key, start: u64, data: &[u8]) -> Result<()> {
        key.validate()?;
        if data.is_empty()
            || start
                .checked_add(data.len() as u64)
                .is_none_or(|n| n > i64::MAX as u64)
        {
            return Err(INVALID);
        }
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        self.put_locked(&[(key, start, data)], || true)
    }
    // Publish a rendering and its optional extension in one revision. The
    // liveness callback runs on the calling thread, never in a Store job.
    fn put_locked(&self, entries: &[(Key, u64, &[u8])], live: impl Fn() -> bool) -> Result<()> {
        let root = self.root()?;
        let mut staged = Vec::<Blob>::new();
        let result = (|| {
            let mut rows = Vec::with_capacity(entries.len());
            for (key, start, data) in entries {
                let blob = self.prepare_blob(&root, data, &mut staged)?;
                rows.push((key.clone(), *start, blob));
            }
            if !live() {
                return Err(STALE);
            }
            self.update(&root, move |db, id| {
                for (key, start, blob) in rows {
                    db.execute("INSERT INTO preview_blob VALUES(?,?,?,?) ON CONFLICT(account,digest) DO UPDATE SET filename=excluded.filename, bytes=excluded.bytes",params![id,blob.digest,blob.filename,blob.bytes as i64])?;
                    db.execute("INSERT INTO preview_ref VALUES(?,?,?,?,?,?,?) ON CONFLICT(account,peer,resource,category,variant) DO UPDATE SET digest=excluded.digest,valid_start=excluded.valid_start",params![id,key.peer,key.resource,key.category,key.variant,blob.digest,start as i64])?;
                }
                Ok(())
            })
        })();
        if result.is_err() && self.isolated(&root.dir).is_ok() {
            for blob in staged {
                if let Ok(path) = blob.verify(&root.dir) {
                    let _ = fs::remove_file(path);
                }
            }
        }
        result
    }
    fn prepare_blob(&self, root: &Root, data: &[u8], staged: &mut Vec<Blob>) -> Result<Blob> {
        let digest = hex(&Sha256::digest(data));
        if let Some(b) = staged.iter().find(|b| b.digest == digest) {
            return Ok(b.clone());
        }
        let d = digest.clone();
        let existing = self.query(move |db, id| {
            Ok(db
                .query_row(
                    "SELECT digest,filename,bytes FROM preview_blob WHERE account=? AND digest=?",
                    (id, d),
                    Blob::row,
                )
                .optional()?)
        })?;
        let _check = self.lease(&root.dir, 0)?;
        let blob = if let Some(b) = existing.filter(|b| b.verify(&root.dir).is_ok()) {
            b
        } else {
            let b = Blob {
                digest,
                filename: format!("{}.bin", random()?),
                bytes: data.len() as u64,
            };
            let mut lease = self.lease(&root.dir, b.bytes)?;
            self.stage(&root.dir, &b, data, &mut lease, |_| Ok(()))?;
            staged.push(b.clone());
            b
        };
        Ok(blob)
    }
    pub fn read(&self, key: Key) -> Result<Option<Reading>> {
        key.validate()?;
        let lock = OPERATIONS.lock().map_err(|_| IO)?;
        let root = self.root()?;
        let found=self.query(move|db,id|Ok(db.query_row("SELECT digest,filename,bytes,valid_start FROM preview_ref JOIN preview_blob USING(account,digest) WHERE account=? AND peer=? AND resource=? AND category=? AND variant=?",params![id,key.peer,key.resource,key.category,key.variant],|r|Ok((Blob::row(r)?,nonnegative(r,3)?))).optional()?))?;
        let Some((blob, start)) = found else {
            return Ok(None);
        };
        let Ok(path) = blob.path(&root.dir) else {
            return Ok(None);
        };
        *READERS
            .lock()
            .map_err(|_| IO)?
            .entry(path.clone())
            .or_default() += 1;
        let mut reading = Reading {
            path,
            start,
            data: Vec::new(),
        };
        drop(lock);
        let Ok(bytes) = fs::read(&reading.path) else {
            return Ok(None);
        };
        if bytes.len() as u64 != blob.bytes || hex(&Sha256::digest(&bytes)) != blob.digest {
            return Ok(None);
        }
        self.query(|_, _| Ok(()))?;
        reading.data = bytes;
        Ok(Some(reading))
    }
}
/// Keep alive for the duration of playback, not just the first frame.
pub struct Reading {
    path: PathBuf,
    pub start: u64,
    pub data: Vec<u8>,
}
impl Drop for Reading {
    fn drop(&mut self) {
        if let Ok(mut readers) = READERS.lock()
            && let Some(n) = readers.get_mut(&self.path)
        {
            *n -= 1;
            if *n == 0 {
                readers.remove(&self.path);
            }
        }
    }
}

mod manage;
mod prefix;
use base64::{Engine, engine::general_purpose::STANDARD};
pub use manage::{Plan, Scope, Usage};
pub use prefix::photo_preview;
async fn run<T: Send + 'static>(
    app: tauri::AppHandle,
    account: String,
    root: String,
    work: impl FnOnce(Cache) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, id, selected) = crate::links::download::context(&app)?;
        if id.to_string() != account || root != selected {
            return Err(STALE);
        }
        let result = work(Cache::open(
            db,
            id,
            crate::workspace::data_dir(&app)?,
            selected.into(),
        )?)?;
        let (_, after, path) = crate::links::download::context(&app)?;
        if after != id || path != root {
            return Err(STALE);
        }
        Ok(result)
    })
    .await
    .map_err(|_| IO)?
}
#[tauri::command]
pub async fn preview_cache(
    app: tauri::AppHandle,
    account: String,
    root: String,
    key: Key,
    value: Option<String>,
) -> Result<Option<String>> {
    run(app, account, root, move |cache| {
        if !matches!(key.category.as_str(), "photo" | "cover")
            || !matches!(key.variant.as_str(), "jpeg" | "png" | "webp")
        {
            return Err(INVALID);
        }
        let prefix = format!("data:image/{};base64,", key.variant);
        if let Some(url) = value {
            let data = STANDARD
                .decode(url.strip_prefix(&prefix).ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
            cache.put(key, 0, &data)?;
            Ok(Some(url))
        } else {
            Ok(cache
                .read(key)?
                .map(|reading| prefix + &STANDARD.encode(&reading.data)))
        }
    })
    .await
}
#[tauri::command]
pub async fn preview_usage(app: tauri::AppHandle, account: String, root: String) -> Result<Usage> {
    run(app, account, root, |cache| cache.usage()).await
}
#[tauri::command]
pub async fn preview_migrate(
    app: tauri::AppHandle,
    account: String,
    root: String,
    directory: PathBuf,
) -> Result<()> {
    run(app, account, root, move |cache| cache.migrate(&directory)).await
}
#[tauri::command]
pub async fn preview_cleanup(
    app: tauri::AppHandle,
    account: String,
    root: String,
    scope: Scope,
    token: Option<String>,
) -> Result<Plan> {
    run(app, account, root, move |cache| cache.cleanup(scope, token)).await
}
#[cfg(test)]
mod tests;
