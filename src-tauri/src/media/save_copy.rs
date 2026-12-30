//! Manual local copies are independent source edges, never queue receipts.
use super::{Result, Store, checked, context};
use crate::storage::{self, Error, volume::Lease};
use rusqlite::{Connection, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek, Write},
    path::Path,
    sync::Arc,
};
pub(crate) mod files;
#[cfg(test)]
mod tests;

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE media_copies(
 copy_id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(copy_id BETWEEN 1 AND 4503599627370495),
 account INTEGER NOT NULL, root TEXT NOT NULL, task_id INTEGER NOT NULL,
 peer INTEGER NOT NULL, message INTEGER NOT NULL, media TEXT NOT NULL,
 source_path TEXT NOT NULL, source_generation INTEGER NOT NULL, attempt INTEGER NOT NULL,
 receipt_copy TEXT NOT NULL, path TEXT NOT NULL UNIQUE, relative TEXT NOT NULL,
 bytes INTEGER NOT NULL CHECK(bytes>0), digest TEXT NOT NULL, finished INTEGER NOT NULL DEFAULT(unixepoch()),
 CHECK(path<>source_path), FOREIGN KEY(account,path) REFERENCES sharing_entities(account,path)
) STRICT;
CREATE INDEX media_copy_source ON media_copies(account,root,task_id);
CREATE TRIGGER media_copy_detach AFTER DELETE ON media_copies BEGIN
 UPDATE sharing_entities SET generation=generation+1 WHERE account=OLD.account AND path=OLD.path;
END;
"#;
const STALE: &str = "账号、目录、文件或下载回执已改变，请刷新";
const IO: &str = "另存失败，请检查文件和目录权限";

#[derive(PartialEq)]
struct Source {
    peer: i64,
    message: i64,
    media: String,
    attempt: i64,
    receipt: String,
    path: String,
    relative: String,
    digest: String,
    bytes: i64,
    generation: i64,
    epoch: i64,
    login: i64,
    canonical: String,
    receipt_id: i64,
}
fn source(c: &Connection, account: i64, root: &str, id: i64) -> storage::Result<Source> {
    Ok(c.query_row("SELECT v.peer,v.message,v.media,v.attempt,v.receipt_copy,v.path,
        coalesce(b.relative,v.relative),v.digest,v.bytes,e.generation,r.epoch,l.generation,v.root,p.rowid
     FROM catalog_completed v JOIN sharing_entities e USING(account,path,bytes,digest)
     JOIN catalog_roots r ON r.account=v.account AND r.root=v.root
     JOIN active_accounts a ON a.id=v.account CROSS JOIN login_generation l
     JOIN receipts p ON p.account=v.account AND p.peer=CAST(v.peer AS TEXT) AND p.message=v.message
       AND p.media=v.media AND p.path=v.path
     LEFT JOIN sharing_bindings b ON b.account=v.account AND b.peer=v.peer AND b.message=v.message
       AND b.media=v.media AND b.path=v.path AND b.digest=v.digest
     WHERE v.account=? AND v.task_root=? AND v.local_id=? AND (SELECT count(*) FROM active_accounts)=1
       AND NOT EXISTS(SELECT 1 FROM workspace_roots WHERE account=v.account AND root<>v.task_root)",
     params![account,root,id],|r|Ok(Source{peer:r.get(0)?,message:r.get(1)?,media:r.get(2)?,attempt:r.get(3)?,receipt:r.get(4)?,path:r.get(5)?,relative:r.get(6)?,digest:r.get(7)?,bytes:r.get(8)?,generation:r.get(9)?,epoch:r.get(10)?,login:r.get(11)?,canonical:r.get(12)?,receipt_id:r.get(13)?}))?)
}
fn relative(base: &str, path: &Path) -> Result<String> {
    path.strip_prefix(base)
        .ok()
        .and_then(Path::to_str)
        .filter(|s| !s.contains(':'))
        .map(|s| s.replace(std::path::MAIN_SEPARATOR, "/"))
        .ok_or(STALE)
}
impl Source {
    fn open(&self, root: &str) -> Result<File> {
        let path = checked(root, &self.path, self.bytes as u64)?;
        if Path::new(root).canonicalize().ok().as_deref() != Some(Path::new(&self.canonical))
            || relative(&self.canonical, &path)? != self.relative
        {
            return Err(STALE);
        }
        files::open(&path)
    }
}
fn transfer(
    db: &Store,
    src: &Source,
    mut input: &File,
    mut output: &File,
    mut lease: Lease,
) -> Result<()> {
    let mut buf = vec![0; 256 * 1024];
    for pass in 0..2 {
        let mut hash = Sha256::new();
        let mut total = 0;
        loop {
            let n = if pass == 0 {
                input.read(&mut buf)
            } else {
                output.read(&mut buf)
            }
            .map_err(|_| IO)?;
            if n == 0 {
                break;
            }
            total += n as i64;
            if total > src.bytes {
                return Err(STALE);
            }
            hash.update(&buf[..n]);
            if pass == 0 {
                lease.check(db, n as u64)?;
                output.write_all(&buf[..n]).map_err(|_| IO)?;
                lease.written(n as u64)?;
            }
        }
        let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if total != src.bytes || digest != src.digest {
            return Err(STALE);
        }
        if pass == 0 {
            output
                .sync_all()
                .and_then(|_| output.rewind())
                .map_err(|_| IO)?;
        }
    }
    Ok(())
}
fn save(
    db: &Store,
    account: i64,
    root: &str,
    id: i64,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let dir = root.to_owned();
    let src = db
        .call(move |c| source(c, account, &dir, id))
        .map_err(|_| STALE)?;
    let input = src.open(root)?;
    let identity = files::stamp(&input)?;
    let path = Path::new(&src.path);
    let (lease, _) = Lease::acquire(db, path.parent().ok_or(STALE)?, src.bytes as u64)?;
    let pending = files::Pending::create(path)?;
    let dest = pending.path.to_str().ok_or(IO)?.to_owned();
    let rel = relative(&src.canonical, &pending.path)?;
    let prepared = (|| {
        checked(root, &dest, 0)?;
        transfer(db, &src, &input, &pending.file, lease)?;
        let written = files::stamp(&pending.file)?;
        recheck()?;
        Ok(written)
    })();
    let root = root.to_owned();
    db.call(move|c|{
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Declare this guard *after* tx: on abort it must drop while the
        // reservation is still held. Uncertain ownership means never unlink.
        let mut pending = pending;
        if storage::sharing::reserved(&tx, &dest)? {
            return Err(Error::StalePage);
        }
        pending.rollback = true;
        let Ok(written) = prepared else {return Err(Error::StalePage)};
        if source(&tx,account,&root,id)?!=src {
            return Err(Error::StalePage);
        }
        tx.execute("INSERT INTO sharing_entities(account,path,bytes,digest) VALUES(?,?,?,?)",params![account,dest,src.bytes,src.digest])?;
        tx.execute("INSERT INTO media_copies(account,root,task_id,peer,message,media,source_path,source_generation,attempt,receipt_copy,path,relative,bytes,digest)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![account,root,id,src.peer,src.message,src.media,src.path,src.generation,src.attempt,src.receipt,dest,rel,src.bytes,src.digest])?;
        if files::stamp(&input)!=Ok(identity) || src.open(&root).and_then(|f|files::stamp(&f))!=Ok(identity)
            || checked(&root,&dest,src.bytes as u64).is_err() || files::stamp(&pending.file)!=Ok(written)
            || !pending.matches() {return Err(Error::StalePage)}
        // COMMIT consumes tx. An uncertain commit is not deletion authority.
        pending.rollback=false;
        tx.commit()?;
        drop(pending);
        Ok(())
    }).map_err(|_|prepared.err().unwrap_or(STALE))
}
#[tauri::command]
pub async fn save_media_copy(
    app: tauri::AppHandle,
    account: String,
    root: String,
    id: i64,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, dir) = context(&app)?;
        if account != user.to_string() || root != dir {
            return Err(STALE);
        }
        save(&db, user, &root, id, || {
            let (current, owner, selected) = context(&app)?;
            if !Arc::ptr_eq(&db, &current) || owner != user || selected != root {
                return Err(STALE);
            }
            Ok(())
        })
    })
    .await
    .map_err(|_| IO)?
}
