//! A bounded queue owns the only connection. Call from blocking tasks, never the UI thread.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::{
    path::Path,
    sync::mpsc::{SyncSender, sync_channel},
    thread,
    time::Duration,
};

const MIGRATIONS: &[&str] = &[
    "CREATE TABLE accounts(id INTEGER PRIMARY KEY CHECK(id>0), binding TEXT NOT NULL CHECK(length(binding)=64)) STRICT;",
    "CREATE TABLE tasks(
        account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<>0),
        message INTEGER NOT NULL CHECK(message>0), media TEXT NOT NULL CHECK(length(media)>0),
        bytes INTEGER NOT NULL CHECK(bytes>=0), state TEXT NOT NULL DEFAULT 'waiting',
        PRIMARY KEY(account,peer,message,media)
    ) STRICT;
    CREATE INDEX by_state ON tasks(account,state);
    CREATE TABLE scans(
        account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<>0),
        scope TEXT NOT NULL, lane TEXT NOT NULL CHECK(lane IN ('history','incremental')),
        cursor INTEGER NOT NULL CHECK(cursor>=0), PRIMARY KEY(account,peer,scope,lane)
    ) STRICT;",
    "CREATE TABLE receipts(
        account INTEGER NOT NULL REFERENCES accounts(id), peer TEXT NOT NULL, message INTEGER NOT NULL,
        media TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0),
        digest TEXT NOT NULL CHECK(length(digest)=64), reused INTEGER NOT NULL,
        elapsed_ms INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT(unixepoch()),
        PRIMARY KEY(account,peer,message,media,path)
    ) STRICT;",
    "ALTER TABLE tasks ADD COLUMN root TEXT;
    ALTER TABLE tasks ADD COLUMN relative TEXT;
    ALTER TABLE tasks ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN available INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN reason TEXT;
    CREATE INDEX dispatch ON tasks(account,root,state,priority DESC,available);",
    "CREATE TABLE platform_wait(account INTEGER PRIMARY KEY REFERENCES accounts(id), until_time INTEGER NOT NULL) STRICT;",
    "CREATE TABLE scan_progress(account INTEGER NOT NULL REFERENCES accounts(id),peer INTEGER NOT NULL,scope TEXT NOT NULL,lane TEXT NOT NULL,seen INTEGER NOT NULL CHECK(seen>=0),pages INTEGER NOT NULL CHECK(pages>0),done INTEGER NOT NULL CHECK(done IN(0,1)), PRIMARY KEY(account,peer,scope,lane)) STRICT;
    CREATE TABLE scan_skips(account INTEGER NOT NULL REFERENCES accounts(id),peer INTEGER NOT NULL,scope TEXT NOT NULL,lane TEXT NOT NULL,message INTEGER NOT NULL CHECK(message>=0),reason TEXT NOT NULL, PRIMARY KEY(account,peer,scope,lane,message)) STRICT;",
    "ALTER TABLE tasks ADD COLUMN layout TEXT NOT NULL DEFAULT '{group}/{file}';",
    "CREATE INDEX receipt_media ON receipts(account,media,bytes,finished DESC);
     CREATE INDEX receipt_digest ON receipts(account,digest,bytes);
     CREATE INDEX receipt_path ON receipts(path);",
    "CREATE TABLE file_owners(account INTEGER NOT NULL REFERENCES accounts(id),path TEXT NOT NULL,digest TEXT NOT NULL,peer TEXT NOT NULL,message INTEGER NOT NULL,media TEXT NOT NULL,relative TEXT NOT NULL,PRIMARY KEY(account,path,digest)) STRICT;
    INSERT OR IGNORE INTO file_owners SELECT r.account,r.path,r.digest,r.peer,r.message,r.media,t.relative FROM receipts r JOIN tasks t ON t.account=r.account AND CAST(t.peer AS TEXT)=r.peer AND t.message=r.message AND t.media=r.media WHERE t.relative IS NOT NULL AND substr(replace(r.path,char(92),'/'),-length(t.relative)-1)='/'||t.relative;",
    "CREATE TABLE group_favorites(account INTEGER NOT NULL REFERENCES accounts(id),peer INTEGER NOT NULL CHECK(peer<0),PRIMARY KEY(account,peer)) STRICT;",
    "CREATE TABLE scan_anchors(account INTEGER NOT NULL REFERENCES accounts(id),peer INTEGER NOT NULL,scope TEXT NOT NULL,anchor INTEGER NOT NULL CHECK(anchor>0),PRIMARY KEY(account,peer,scope)) STRICT;",
    "CREATE TABLE subscriptions(id INTEGER PRIMARY KEY AUTOINCREMENT, account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<0), root TEXT NOT NULL CHECK(length(root)>0), options TEXT NOT NULL CHECK(json_valid(options)), paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)), revision INTEGER NOT NULL DEFAULT 1, UNIQUE(account,peer)) STRICT;
    CREATE TABLE sync_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, subscription INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE, revision INTEGER NOT NULL, started INTEGER NOT NULL DEFAULT(unixepoch()), finished INTEGER, result TEXT, added INTEGER NOT NULL DEFAULT 0 CHECK(added>=0)) STRICT;
    CREATE UNIQUE INDEX sync_active ON sync_runs(subscription) WHERE finished IS NULL;
    CREATE INDEX sync_recent ON sync_runs(subscription,id DESC);",
    "CREATE TABLE schedules(subscription INTEGER PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK(mode IN ('startup','interval','daily')), value INTEGER NOT NULL,
        due INTEGER NOT NULL, launch TEXT NOT NULL DEFAULT '', proxy TEXT NOT NULL,
        CHECK((mode='interval' AND value BETWEEN 1 AND 1440) OR (mode='daily' AND value BETWEEN 0 AND 1439) OR (mode='startup' AND value=0))) STRICT;
    CREATE INDEX schedule_due ON schedules(due);",
    quota::SCHEMA,
    "ALTER TABLE tasks ADD COLUMN network_failures INTEGER NOT NULL DEFAULT 0 CHECK(network_failures BETWEEN 0 AND 4);",
    bot::SCHEMA,
    "CREATE TABLE bot_tokens(account INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, sealed BLOB NOT NULL CHECK(length(sealed)>0)) STRICT;",
    "ALTER TABLE tasks ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0,1));
     CREATE INDEX library ON tasks(account,root,state);",
    "ALTER TABLE tasks ADD COLUMN receipt_path TEXT;",
    "ALTER TABLE tasks ADD COLUMN failed_at INTEGER;
     CREATE TRIGGER failure_date AFTER UPDATE OF state ON tasks WHEN NEW.state='failed'
     BEGIN UPDATE tasks SET failed_at=unixepoch() WHERE rowid=NEW.rowid; END;",
    "ALTER TABLE tasks ADD COLUMN receipt_copy TEXT;
     UPDATE tasks AS t SET receipt_copy=(SELECT CASE WHEN count(*)=1 THEN json_array(path,digest,reused,elapsed_ms,finished) END FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND bytes=t.bytes AND (t.receipt_path IS NULL OR path=t.receipt_path)) WHERE state='completed';",
    "ALTER TABLE tasks ADD COLUMN duration_ms INTEGER CHECK(duration_ms>0);",
    "CREATE TABLE signed_out(account INTEGER PRIMARY KEY REFERENCES accounts(id), pending INTEGER NOT NULL CHECK(pending IN (0,1))) STRICT;
     CREATE VIEW active_accounts AS SELECT id,binding FROM accounts WHERE id NOT IN (SELECT account FROM signed_out);",
    "CREATE TABLE workspace_roots(account INTEGER PRIMARY KEY REFERENCES accounts(id),root TEXT NOT NULL) STRICT;",
    bot::PENDING_SCHEMA,
    tracking::SCHEMA,
    catalog::SCHEMA,
    volume::SCHEMA,
    catalog::receipts::SCHEMA,
    catalog::feed::SCHEMA,
    preview_cache::SCHEMA,
    catalog::search::SCHEMA,
    catalog::versions::SCHEMA,
    tracking::manage::SCHEMA,
    queue::PATH_SCHEMA,
    tracking::grant::SCHEMA,
    playback::SCHEMA,
    discovery::SCHEMA,
    features::SCHEMA,
    sharing::SCHEMA,
    crate::media::save_copy::SCHEMA,
    "ALTER TABLE tasks ADD COLUMN dedup_mark INTEGER NOT NULL DEFAULT 0 CHECK(dedup_mark IN (0,1));",
    tracking::restore::SCHEMA,
    access::SCHEMA,
    catalog::anchor::SCHEMA,
    cadence::SCHEMA,
    "SELECT 1;", // Former routing placeholder; preserve installed migration numbers.
    queue::ORIGIN_SCHEMA,
    sharing::INTENT_SCHEMA,
    routing::SCHEMA,
    discovery::ACTIVITY_SCHEMA,
    preview_cache::PLAYBACK_SCHEMA,
    sync_center::SCHEMA,
    "CREATE TABLE IF NOT EXISTS account_proxy(account INTEGER PRIMARY KEY REFERENCES accounts(id),port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)) STRICT;",
    quota::LEDGER,
    access::QUEUE_SCHEMA,
    "ALTER TABLE pending_delivery ADD COLUMN token TEXT CHECK(token IS NULL OR length(token)=64);",
    "CREATE TABLE preview_blocks(account INTEGER NOT NULL,peer INTEGER NOT NULL,
        header BLOB NOT NULL CHECK(length(header)=32),PRIMARY KEY(account,header)) WITHOUT ROWID, STRICT;
     INSERT OR IGNORE INTO preview_blocks SELECT account,peer,header FROM preview_slots;
     DROP TABLE preview_slots;",
    "ALTER TABLE tasks ADD COLUMN source_title TEXT;
     ALTER TABLE tasks ADD COLUMN source_poster TEXT;
     CREATE TRIGGER clear_download_preview AFTER UPDATE OF state ON tasks
     WHEN NEW.state IN ('cancelled','removed') BEGIN
       UPDATE tasks SET source_title=NULL,source_poster=NULL WHERE rowid=NEW.rowid;
     END;",
    // Older releases required a second click to start. Never silently run their pending requests.
    "UPDATE tasks SET state='paused',user_blocked=1,reason='升级前尚未开始，点击恢复即可下载'
     WHERE origin<>'subscription' AND state IN ('waiting','cooldown') AND resume_space=0
       AND root IS NOT NULL AND relative IS NOT NULL AND write_authorized=1;",

];
pub mod access;
pub mod sync_center;
pub mod cadence;
pub mod routing;
pub mod bot;
pub mod catalog;
pub mod dedup;
pub mod discovery;
pub mod features;
pub mod playback;
pub mod sharing;
pub mod dispatch;
pub mod preview_cache;
pub mod tracking;
pub mod volume;
pub mod favorites;
pub mod queue;
pub mod quota;
pub mod scan;
pub mod schedule;
pub mod subscriptions;
#[cfg(unix)]
pub(crate) mod unix;
#[derive(Debug)]
pub enum Error {
    Sql(rusqlite::Error),
    FutureSchema,
    UnsafeSqlite,
    Closed,
    WrongAccount,
    StalePage,
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sql(e)
    }
}
pub(crate) type Result<T> = std::result::Result<T, Error>;
fn migrate(db: &mut Connection, steps: &[&str]) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !(0..=steps.len() as i64).contains(&version) {
        return Err(Error::FutureSchema);
    }
    for (index, sql) in steps.iter().enumerate().skip(version as usize) {
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (index + 1) as i64)?;
    }
    tx.commit()?;
    Ok(())
}
fn connect(path: &Path) -> Result<Connection> {
    if rusqlite::version_number() < 3_051_003 {
        return Err(Error::UnsafeSqlite);
    }
    #[cfg(unix)]
    let mut db = {
        let path = unix::database(path, true).map_err(|_| Error::UnsafeSqlite)?;
        Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?
    };
    #[cfg(not(unix))]
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    if mode != "wal" {
        return Err(Error::UnsafeSqlite);
    }
    db.execute_batch(
        "PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;",
    )?;
    migrate(&mut db, MIGRATIONS)?;
    Ok(db)
}
type Work = Box<dyn FnOnce(&mut Connection) + Send>;
pub(crate) mod speed;
pub struct Store {
    pub(crate) speed: speed::Speed,
    sender: Option<SyncSender<Work>>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Drop for Store {
    fn drop(&mut self) {
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
#[derive(Clone, Debug)]
pub struct Stream {
    pub account: i64,
    pub peer: i64,
    pub scope: String,
    pub incremental: bool,
}
impl Stream {
    fn lane(&self) -> &'static str {
        if self.incremental {
            "incremental"
        } else {
            "history"
        }
    }
}
#[derive(Debug)]
pub struct Item {
    pub message: i32,
    pub media: String,
    pub bytes: i64,
}
fn cursor(db: &Connection, s: &Stream) -> Result<Option<i64>> {
    Ok(db
        .query_row(
            "SELECT cursor FROM scans WHERE account=? AND peer=? AND scope=? AND lane=?",
            params![s.account, s.peer, s.scope, s.lane()],
            |r| r.get(0),
        )
        .optional()?)
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut db = connect(path)?;
        let (sender, rx) = sync_channel::<Work>(32);
        let worker = thread::Builder::new()
            .name("tgd-store".into())
            .spawn(move || {
                for job in rx {
                    job(&mut db)
                }
            })
            .map_err(|_| Error::Closed)?;
        Ok(Self {
            speed: Default::default(),
            sender: Some(sender),
            worker: Some(worker),
        })
    }
    pub(crate) fn call<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = sync_channel(1);
        self.sender
            .as_ref()
            .ok_or(Error::Closed)?
            .send(Box::new(move |db| {
                let _ = tx.send(job(db));
            }))
            .map_err(|_| Error::Closed)?;
        rx.recv().map_err(|_| Error::Closed)?
    }
    pub fn register(&self, account: i64, binding: String) -> Result<()> {
        self.call(move |db| {
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO accounts VALUES(?,?) ON CONFLICT(id) DO NOTHING",
                params![account, binding],
            )?;
            let saved: String =
                tx.query_row("SELECT binding FROM accounts WHERE id=?", [account], |r| {
                    r.get(0)
                })?;
            if saved != binding {
                return Err(Error::WrongAccount);
            }
            tx.commit()?;
            Ok(())
        })
    }
    pub(crate) fn owner(&self) -> Result<Option<(u64, String)>> {
        self.call(|db| {
            let count: i64 =
                db.query_row("SELECT count(*) FROM active_accounts", [], |row| row.get(0))?;
            if count > 1 {
                return Err(Error::WrongAccount);
            }
            Ok(db
                .query_row("SELECT id,binding FROM active_accounts", [], |r| {
                    let id = r.get::<_, i64>(0)?;
                    let user = u64::try_from(id)
                        .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, id))?;
                    Ok((user, r.get(1)?))
                })
                .optional()?)
        })
    }
    pub fn position(&self, s: Stream) -> Result<Option<i64>> {
        self.call(move |db| cursor(db, &s))
    }
    pub fn task_count(&self, account: i64) -> Result<i64> {
        self.call(move |db| {
            Ok(db.query_row(
                "SELECT count(*) FROM tasks WHERE account=?",
                [account],
                |r| r.get(0),
            )?)
        })
    }
    pub fn commit_page(
        &self,
        s: Stream,
        expected: Option<i64>,
        next: i64,
        items: Vec<Item>,
    ) -> Result<usize> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if cursor(&tx,&s)?!=expected{return Err(Error::StalePage)}
            let mut inserted=0;
            for i in items{
                inserted+=tx.execute("INSERT INTO tasks(account,peer,message,media,bytes) VALUES(?,?,?,?,?) ON CONFLICT(account,peer,message,media) DO NOTHING",params![s.account,s.peer,i.message,i.media,i.bytes])?;
            }
            tx.execute("INSERT INTO scans VALUES(?,?,?,?,?) ON CONFLICT(account,peer,scope,lane) DO UPDATE SET cursor=excluded.cursor",params![s.account,s.peer,s.scope,s.lane(),next])?;
            tx.commit()?;Ok(inserted)
        })
    }
}
#[cfg(test)]
mod tests;
