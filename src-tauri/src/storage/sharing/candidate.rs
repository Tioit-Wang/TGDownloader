use super::*;
use crate::media::save_copy::files;
use crate::storage::dedup::{Intent, disputed, source_allowed};
use sha2::{Digest, Sha256};
use std::path::Path;

pub(crate) struct Candidate {
    pub path: String,
    pub digest: String,
    pub generation: i64,
    pub relative: String,
    pub root: String,
    pub bytes: i64,
}

/// The resolver already pinned the desired source. A candidate's *own* digest
/// must never be passed as evidence for the remote target's unknown digest.
/// Used both for recall and in complete_job's IMMEDIATE transaction.
pub(crate) fn candidates(db: &Connection, job: &Job) -> Result<Vec<Candidate>> {
    let media = job.row["media_id"].as_str().ok_or(Error::StalePage)?;
    let size = job.row["size"].as_i64().ok_or(Error::StalePage)?;
    if size <= 0
        || !source_allowed(
            Intent::Explicit,
            true,
            disputed(db, job.account, media)?,
            false,
        )
    {
        return Ok(vec![]);
    }
    let pinned = match crate::storage::routing::pinned_task(db, job) {
        Ok(id) => id,
        Err(Error::StalePage) => return Ok(vec![]),
        Err(e) => return Err(e),
    };
    let mut stmt = db.prepare_cached(
        "SELECT DISTINCT c.path,c.digest,e.generation,coalesce(b.relative,c.relative),c.task_root,c.bytes
         FROM tasks t JOIN catalog_completed c ON c.account=t.account AND c.task_root=t.root
          AND c.media=t.media AND c.bytes=t.bytes
         JOIN sharing_entities e ON e.account=c.account AND e.path=c.path AND e.bytes=c.bytes AND e.digest=c.digest
         LEFT JOIN sharing_bindings b ON b.account=c.account AND b.peer=c.peer AND b.message=c.message
          AND b.media=c.media AND b.path=c.path AND b.digest=c.digest
         WHERE t.account=? AND t.rowid=? AND t.attempt=? AND t.state='downloading' AND t.write_authorized=1
           AND t.save_copy=0 AND t.account IN (SELECT id FROM active_accounts)
           AND t.media=? AND t.bytes=? AND t.peer=? AND t.message=? AND t.relative=?
           AND (?9 IS NULL OR c.local_id=?9)
           AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=c.account AND g.peer=c.peer
                          AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
           AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=t.account AND g.peer=t.peer
                          AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
           AND NOT EXISTS(SELECT 1 FROM workspace_roots w WHERE w.account=t.account AND w.root<>t.root)
           AND NOT EXISTS(SELECT 1 FROM catalog_roots r WHERE r.account=t.account AND r.root<>c.root)
           AND NOT EXISTS(SELECT 1 FROM catalog_groups g JOIN catalog_items i ON i.scope=g.id
              JOIN catalog_sources s ON s.resource=i.id WHERE g.account=t.account AND g.peer=t.peer
              AND i.message=t.message AND i.item=0 AND s.source=t.media AND s.version<>i.current_version)
         ORDER BY c.path LIMIT 8",
    )?;
    let rows = stmt.query_map(
        params![
            job.account,
            job.id,
            job.attempt,
            media,
            size,
            job.row["peer"].as_str(),
            job.row["message_id"].as_i64(),
            job.row["path"].as_str(),
            pinned
        ],
        |r| {
            Ok(Candidate {
                path: r.get(0)?,
                digest: r.get(1)?,
                generation: r.get(2)?,
                relative: r.get(3)?,
                root: r.get(4)?,
                bytes: r.get(5)?,
            })
        },
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

impl Candidate {
    pub(crate) fn open(&self) -> Result<File> {
        verified_file(
            &self.root,
            &self.path,
            &self.relative,
            self.bytes,
            &self.digest,
        )
    }
}

/// Bind the canonical file to the allocated path or a previously verified
/// sharing edge. Reject aliases, hard links and replacement during hashing.
pub(crate) fn verified_file(
    root: &str,
    path: &str,
    relative: &str,
    bytes: i64,
    digest: &str,
) -> Result<File> {
    let stale = |_| Error::StalePage;
    let base = Path::new(root).canonicalize().map_err(stale)?;
    if bytes <= 0
        || !base.is_dir()
        || relative.contains([':', '\\', '\0'])
        || relative.split('/').any(|p| matches!(p, "" | "." | ".."))
        || relative
            .split('/')
            .fold(base, |dir, part| dir.join(part))
            .to_str()
            != Some(path)
    {
        return Err(Error::StalePage);
    }
    let file = crate::media::checked(root, path, bytes as u64).map_err(|_| Error::StalePage)?;
    let mut input = files::open(&file).map_err(|_| Error::StalePage)?;
    let stamp = files::stamp(&input).map_err(|_| Error::StalePage)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 128 * 1024];
    let mut total = 0_u64;
    loop {
        let n = std::io::Read::read(&mut input, &mut buf).map_err(stale)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > bytes as u64 {
            return Err(Error::StalePage);
        }
        hash.update(&buf[..n]);
    }
    let actual: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if total != bytes as u64
        || digest != actual
        || files::stamp(&input) != Ok(stamp)
        || files::open(&file).and_then(|h| files::stamp(&h)) != Ok(stamp)
        || crate::media::checked(root, path, bytes as u64).is_err()
    {
        return Err(Error::StalePage);
    }
    Ok(input)
}
