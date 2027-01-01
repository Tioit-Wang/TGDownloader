//! Local-only video fingerprints. A task id is never a durable file identity.
use super::{Error, Store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};
mod file;
mod preview;
use file::open;
#[cfg(windows)]
pub(crate) use file::windows_identity;

pub(super) const SCHEMA: &str = r#"
CREATE TABLE video_features(
 account INTEGER NOT NULL,root TEXT NOT NULL,path TEXT NOT NULL,stamp TEXT NOT NULL,
 bytes INTEGER NOT NULL,digest TEXT NOT NULL,algorithm INTEGER NOT NULL,
 PRIMARY KEY(account,root,path)) STRICT;
CREATE INDEX video_digest ON video_features(account,root,digest,bytes);
CREATE TABLE video_sources(
 account INTEGER NOT NULL,root TEXT NOT NULL,local_id INTEGER NOT NULL,media TEXT NOT NULL,
 receipt TEXT NOT NULL,path TEXT NOT NULL,stamp TEXT NOT NULL,duration_ms INTEGER,width INTEGER,height INTEGER,
 codec TEXT,dhash INTEGER,weak INTEGER,version TEXT,quality TEXT,
 PRIMARY KEY(account,root,local_id)) STRICT;
CREATE TRIGGER video_remove BEFORE DELETE ON tasks BEGIN
 DELETE FROM video_sources WHERE account=OLD.account AND root=OLD.root AND local_id=OLD.rowid;
END;
CREATE TABLE video_progress(account INTEGER NOT NULL,root TEXT NOT NULL,cursor INTEGER NOT NULL,
 PRIMARY KEY(account,root)) STRICT;
"#;
const VERSION: i64 = 1;
const STALE: &str = "媒体账号、目录、文件或回执已改变，请刷新";
type Result<T> = std::result::Result<T, &'static str>;
#[derive(Clone, PartialEq)]
struct Scope {
    account: i64,
    root: String,
    canonical: String,
    generation: i64,
    epoch: i64,
}
impl Scope {
    fn new(db: &Store, account: i64, root: &str) -> Result<Self> {
        let canonical = Path::new(root)
            .canonicalize()
            .map_err(|_| STALE)?
            .into_os_string()
            .into_string()
            .map_err(|_| STALE)?;
        let root = root.to_owned();
        db.call(move |c| {
            let mut s = Scope {
                account,
                root,
                canonical,
                generation: 0,
                epoch: 0,
            };
            (s.generation, s.epoch) = s.current(c)?;
            Ok(s)
        })
        .map_err(|_| STALE)
    }
    fn current(&self, c: &Connection) -> super::Result<(i64, i64)> {
        Ok(c.query_row("SELECT generation,epoch FROM login_generation CROSS JOIN catalog_roots r JOIN active_accounts a ON a.id=r.account WHERE a.id=? AND r.root=? AND (SELECT count(*) FROM active_accounts)=1 AND NOT EXISTS(SELECT 1 FROM workspace_roots WHERE account=a.id AND root<>?)",params![self.account,self.canonical,self.root],|r|Ok((r.get(0)?,r.get(1)?)))?)
    }
    fn check(&self, c: &Connection) -> super::Result<()> {
        if self.current(c)? != (self.generation, self.epoch) {
            return Err(Error::StalePage);
        }
        Ok(())
    }
}
#[derive(Clone, PartialEq)]
struct Source {
    id: i64,
    peer: i64,
    message: i64,
    media: String,
    path: String,
    receipt: String,
    attempt: i64,
    bytes: i64,
    digest: String,
    relative: String,
    bound: String,
    finished: i64,
    favorite: bool,
    duration: Option<i64>,
    version: Option<String>,
    quality: Option<String>,
    metadata: Option<String>,
}
impl Source {
    fn row(&self) -> Value {
        let name = self.relative.rsplit('/').next().unwrap_or_default();
        json!({"id":self.id,"peer":self.peer.to_string(),"message":self.message,"media_id":self.media,"bytes":self.bytes,"finished":self.finished,"favorite":self.favorite,"durationMs":self.duration,"name":name,"format":name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase()})
    }
}
#[derive(Clone, Default, PartialEq)]
struct Detail {
    duration: Option<i64>,
    width: Option<i64>,
    height: Option<i64>,
    codec: Option<String>,
    hash: Option<i64>,
    weak: Option<bool>,
}
#[derive(Clone, PartialEq)]
struct Item {
    src: Source,
    stamp: Option<String>,
    actual: Option<String>,
    detail: Option<Detail>,
}
fn load(
    c: &Connection,
    s: &Scope,
    after: i64,
    only: Option<i64>,
    limit: i64,
) -> super::Result<Vec<Item>> {
    s.check(c)?;
    let mut stmt=c.prepare_cached("SELECT v.local_id,v.peer,v.message,v.media,v.path,v.receipt_copy,v.attempt,v.bytes,v.digest,v.relative,
 json_extract(v.receipt_copy,'$[4]'),t.favorite,t.duration_ms,m.version,nullif(q.quality,''),d.metadata,
 f.stamp,f.digest,x.local_id,x.duration_ms,x.width,x.height,x.codec,x.dhash,x.weak,coalesce(b.relative,v.relative)
 FROM catalog_completed v JOIN tasks t ON t.rowid=v.local_id
 LEFT JOIN sharing_bindings b ON b.account=v.account AND b.peer=v.peer AND b.message=v.message AND b.media=v.media AND b.path=v.path AND b.digest=v.digest
 LEFT JOIN catalog_matched m ON m.local_id=v.local_id
 LEFT JOIN catalog_sources q ON q.resource=m.resource AND q.version=m.version AND q.source=m.source
 LEFT JOIN catalog_display d ON d.resource=m.resource AND d.version=m.version
 LEFT JOIN video_features f ON f.account=v.account AND f.root=v.task_root AND f.path=v.path AND f.algorithm=? AND f.bytes=v.bytes
 LEFT JOIN video_sources x ON x.account=v.account AND x.root=v.task_root AND x.local_id=v.local_id AND x.media=v.media AND x.receipt=v.receipt_copy AND x.path=v.path AND x.stamp=f.stamp AND x.version IS m.version AND x.quality IS nullif(q.quality,'')
 WHERE v.account=? AND v.task_root=? AND v.local_id>?4 AND v.local_id<=coalesce(?5,4503599627370495)
 AND (v.relative LIKE '%.mp4' OR v.relative LIKE '%.webm' OR v.relative LIKE '%.mkv') ORDER BY v.local_id LIMIT ?6")?;
    let rows = stmt.query_map(
        params![
            VERSION,
            s.account,
            s.root,
            only.map_or(after, |id| id.saturating_sub(1).max(0)),
            only,
            limit
        ],
        |r| {
            Ok(Item {
                src: Source {
                    id: r.get(0)?,
                    peer: r.get(1)?,
                    message: r.get(2)?,
                    media: r.get(3)?,
                    path: r.get(4)?,
                    receipt: r.get(5)?,
                    attempt: r.get(6)?,
                    bytes: r.get(7)?,
                    digest: r.get(8)?,
                    relative: r.get(9)?,
                    bound: r.get(25)?,
                    finished: r.get(10)?,
                    favorite: r.get(11)?,
                    duration: r.get(12)?,
                    version: r.get(13)?,
                    quality: r.get(14)?,
                    metadata: r.get(15)?,
                },
                stamp: r.get(16)?,
                actual: r.get(17)?,
                detail: if r.get::<_, Option<i64>>(18)?.is_some() {
                    Some(Detail {
                        duration: r.get(19)?,
                        width: r.get(20)?,
                        height: r.get(21)?,
                        codec: r.get(22)?,
                        hash: r.get(23)?,
                        weak: r.get(24)?,
                    })
                } else {
                    None
                },
            })
        },
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
fn rows(db: &Store, s: &Scope, after: i64, only: Option<i64>, limit: i64) -> Result<Vec<Item>> {
    let s = s.clone();
    db.call(move |c| load(c, &s, after, only, limit))
        .map_err(|_| STALE)
}
#[cfg(test)]
thread_local! {static READ:std::cell::Cell<usize>=const{std::cell::Cell::new(0)};}
fn digest(mut f: &File, cancel: &impl Fn() -> bool) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    loop {
        if cancel() {
            return Err(STALE);
        }
        let n = f.read(&mut buf).map_err(|_| STALE)?;
        if n == 0 {
            break;
        }
        #[cfg(test)]
        READ.set(READ.get() + n);
        hash.update(&buf[..n]);
    }
    Ok(hex(&hash.finalize()))
}
fn hex(data: &[u8]) -> String {
    use std::fmt::Write;
    data.iter().fold(String::new(), |mut s, x| {
        write!(s, "{x:02x}").unwrap();
        s
    })
}
fn verify(
    db: &Store,
    s: &Scope,
    item: &mut Item,
    force: bool,
    cancel: &impl Fn() -> bool,
) -> Result<&'static str> {
    let v = &item.src;
    let Some((file, stamp)) = open(s, v) else {
        return Ok("missing");
    };
    let fresh = item.stamp.as_ref() == Some(&stamp);
    if !force && item.stamp.is_none() {
        return Ok("pending");
    }
    let actual = if fresh {
        item.actual.clone().ok_or(STALE)?
    } else {
        digest(&file, cancel)?
    };
    let status = if actual == v.digest {
        "ready"
    } else {
        "changed"
    };
    if fresh && !force && item.detail.is_some() {
        return Ok(status);
    }
    let detail = if status == "ready" {
        preview::details(db, s, v, item.detail.as_ref().filter(|_| fresh))
    } else {
        Detail::default()
    };
    if fresh && item.detail.as_ref() == Some(&detail) {
        return Ok(status);
    }
    if cancel() {
        return Err(STALE);
    }
    let before = item.clone();
    let scope = s.clone();
    item.actual = Some(actual);
    item.stamp = Some(stamp);
    item.detail = Some(detail);
    let updated = item.clone();
    db.call(move |c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let v = &updated.src;
        let d = updated.detail.as_ref().unwrap();
        if load(&tx, &scope, 0, Some(v.id), 1)?.first() != Some(&before) {
            return Err(Error::StalePage);
        }
        let (_guard, current) = open(&scope, v).ok_or(Error::StalePage)?;
        if updated.stamp.as_ref() != Some(&current) {
            return Err(Error::StalePage);
        }
        tx.execute(
            "INSERT OR REPLACE INTO video_features VALUES(?,?,?,?,?,?,?)",
            params![
                scope.account,
                scope.root,
                v.path,
                current,
                v.bytes,
                updated.actual,
                VERSION
            ],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO video_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                scope.account,
                scope.root,
                v.id,
                v.media,
                v.receipt,
                v.path,
                current,
                d.duration,
                d.width,
                d.height,
                d.codec,
                d.hash,
                d.weak,
                v.version,
                v.quality
            ],
        )?;
        tx.commit()?;
        Ok(())
    })
    .map_err(|_| STALE)?;
    Ok(status)
}
impl Store {
    pub fn index_completed(&self, account: i64, root: &str, id: i64) -> Result<()> {
        let s = Scope::new(self, account, root)?;
        let mut item = rows(self, &s, 0, Some(id), 1)?.pop().ok_or(STALE)?;
        if verify(self, &s, &mut item, true, &|| false)? != "ready" {
            return Err(STALE);
        }
        Ok(())
    }
}
impl Store {
    pub fn backfill_features(
        &self,
        account: i64,
        root: &str,
        limit: usize,
        cancelled: impl Fn() -> bool,
    ) -> Result<usize> {
        if limit == 0 || cancelled() {
            return Ok(0);
        }
        let s = Scope::new(self, account, root)?;
        let scope = s.clone();
        let mut cursor = self
            .call(move |c| {
                scope.check(c)?;
                Ok(c.query_row(
                    "SELECT cursor FROM video_progress WHERE account=? AND root=?",
                    params![account, scope.root],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
                .unwrap_or(0))
            })
            .map_err(|_| STALE)?;
        let batch = rows(self, &s, cursor, None, limit.min(64) as i64)?;
        let mut done = 0;
        let checkpoint = |last: i64, next: i64| {
            let scope = s.clone();
            self.call(move|c|{
 let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;scope.check(&tx)?;
 let n=tx.execute("INSERT INTO video_progress VALUES(?,?,?) ON CONFLICT(account,root) DO UPDATE SET cursor=excluded.cursor WHERE cursor=?",params![account,scope.root,next,last])?;
 if n!=1{return Err(Error::StalePage)}tx.commit()?;Ok(())}).map_err(|_|STALE)
        };
        if batch.is_empty() && cursor != 0 {
            checkpoint(cursor, 0)?;
        }
        let work = super::sync_center::activity::Work::start(
            account,
            s.generation,
            root,
            "补建查重索引",
            None,
            None,
        );
        // A temporary loss of idle priority must not silently resume a manual
        // pause. Revalidate identity while parked; recheck the lane before I/O.
        let active = |n| {
            work.checkpoint(n, "补建查重索引", || {
                let scope = s.clone();
                self.call(move |c| scope.check(c)).is_ok()
            })
        };
        for row in batch {
            if !active(0) || cancelled() {
                break;
            }
            // A previous row in this batch may have verified this same physical file.
            let mut item = rows(self, &s, 0, Some(row.src.id), 1)?.pop().ok_or(STALE)?;
            if item.src != row.src {
                return Err(STALE);
            }
            let result = verify(self, &s, &mut item, true, &|| !active(0) || cancelled());
            if cancelled() {
                break;
            }
            result?;
            checkpoint(cursor, item.src.id)?;
            cursor = item.src.id;
            done += 1;
            if !active(1) {
                break;
            }
        }
        Ok(done)
    }
}
mod query;
#[cfg(test)]
mod tests;
