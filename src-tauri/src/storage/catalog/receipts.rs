//! Bridge queue receipts to catalog metadata. Only an explicit open reads the file.
use super::*;

// Intake uses item=0 and media_id as source (including alternative qualities).
// Tasks have no version column. Never infer a new version from a source reused
// across versions: only an already pinned, identical file may still be opened.
// On Windows the workspace stores a DOS path but verify() stores a canonical path.
pub(crate) const SCHEMA: &str = r#"
CREATE INDEX catalog_source_identity ON catalog_sources(resource,source,version);
CREATE VIEW catalog_completed AS
 SELECT t.rowid AS local_id,t.account,t.peer,t.message,t.media,t.attempt,t.receipt_copy,
        t.root AS task_root,t.bytes,r.path,r.digest,t.relative,
        CASE WHEN substr(t.root,2,2)=':\' THEN '\\?\'||t.root ELSE t.root END AS root
 FROM tasks t JOIN receipts r ON r.account=t.account AND r.peer=CAST(t.peer AS TEXT)
  AND r.message=t.message AND r.media=t.media AND r.path=t.receipt_path AND r.bytes=t.bytes
 WHERE t.state='completed' AND t.rowid>0 AND t.rowid<4503599627370496
  AND t.receipt_copy=json_array(r.path,r.digest,r.reused,r.elapsed_ms,r.finished)
  AND r.digest NOT GLOB '*[^0-9a-f]*' AND length(CAST(r.digest AS BLOB))=64
  AND r.reused BETWEEN 0 AND r.bytes AND r.elapsed_ms>=0
  AND length(t.root)>0 AND length(t.relative)>0 AND instr(t.relative,':')=0
  AND instr(t.relative,'\')=0 AND instr(t.relative,char(0))=0
  AND instr('/'||t.relative||'/','/../')=0 AND instr('/'||t.relative||'/','/./')=0
  AND instr('/'||t.relative||'/','//')=0;
CREATE VIEW catalog_matched AS
 SELECT c.*,i.id AS resource,s.version,s.source
 FROM catalog_completed c JOIN catalog_groups g ON g.account=c.account AND g.peer=c.peer
 JOIN catalog_items i ON i.scope=g.id AND i.message=c.message AND i.item=0
 JOIN catalog_sources s ON s.resource=i.id AND s.source=c.media
 WHERE c.path=CASE WHEN substr(c.root,1,1)='/' THEN rtrim(c.root,'/')||'/'||c.relative
                   WHEN substr(c.root,1,4)='\\?\' THEN rtrim(c.root,'\')||'\'||replace(c.relative,'/','\') END
 AND (NOT EXISTS(SELECT 1 FROM catalog_sources x WHERE x.resource=i.id AND x.source=s.source AND x.version<>s.version)
      OR EXISTS(SELECT 1 FROM catalog_files f WHERE f.resource=i.id AND f.version=s.version
        AND f.source=s.source AND f.root=c.root AND f.relative=c.relative AND f.digest=c.digest));

CREATE VIEW catalog_bind AS SELECT resource,version,source,root,relative,digest FROM catalog_matched;
CREATE TRIGGER catalog_bind_file INSTEAD OF INSERT ON catalog_bind BEGIN
 INSERT INTO catalog_files VALUES(NEW.resource,NEW.version,NEW.source,NEW.root,NEW.relative,NEW.digest,0)
 ON CONFLICT(resource,version,source,root) DO UPDATE SET relative=excluded.relative,digest=excluded.digest,missing=0;
END;
INSERT INTO catalog_bind SELECT * FROM catalog_bind;
CREATE TRIGGER catalog_bind_source AFTER INSERT ON catalog_sources BEGIN
 INSERT INTO catalog_bind SELECT * FROM catalog_bind
 WHERE resource=NEW.resource AND version=NEW.version AND source=NEW.source;
END;
CREATE TRIGGER catalog_bind_task AFTER INSERT ON tasks WHEN NEW.state='completed' BEGIN
 INSERT INTO catalog_bind SELECT resource,version,source,root,relative,digest FROM catalog_matched WHERE local_id=NEW.rowid;
END;
CREATE TRIGGER catalog_remove_task BEFORE DELETE ON tasks WHEN OLD.state='completed' BEGIN
 UPDATE catalog_files SET missing=1 WHERE (resource,version,source,root,relative,digest) IN
  (SELECT resource,version,source,root,relative,digest FROM catalog_matched WHERE local_id=OLD.rowid);
END;
CREATE TRIGGER catalog_change_task BEFORE UPDATE OF state,receipt_path,receipt_copy,root,relative,bytes,account,peer,message,media ON tasks
 WHEN OLD.state='completed' BEGIN
 UPDATE catalog_files SET missing=1 WHERE (resource,version,source,root,relative,digest) IN
  (SELECT resource,version,source,root,relative,digest FROM catalog_matched WHERE local_id=OLD.rowid);
END;
CREATE TRIGGER catalog_rebind_task AFTER UPDATE OF state,receipt_path,receipt_copy,root,relative,bytes,account,peer,message,media ON tasks
 WHEN NEW.state='completed' BEGIN
 INSERT INTO catalog_bind SELECT resource,version,source,root,relative,digest FROM catalog_matched WHERE local_id=NEW.rowid;
END;
CREATE TRIGGER catalog_bind_receipt AFTER INSERT ON receipts BEGIN
 INSERT INTO catalog_bind SELECT resource,version,source,root,relative,digest FROM catalog_matched
 WHERE account=NEW.account AND peer=CAST(NEW.peer AS INTEGER) AND message=NEW.message AND media=NEW.media AND path=NEW.path;
END;
CREATE TRIGGER catalog_rebind_receipt AFTER UPDATE ON receipts BEGIN
 INSERT INTO catalog_bind SELECT resource,version,source,root,relative,digest FROM catalog_matched
 WHERE account=NEW.account AND peer=CAST(NEW.peer AS INTEGER) AND message=NEW.message AND media=NEW.media AND path=NEW.path;
END;
CREATE TRIGGER catalog_unbind_receipt BEFORE DELETE ON receipts BEGIN
 UPDATE catalog_files SET missing=1 WHERE (resource,version,source,root,relative,digest) IN
  (SELECT resource,version,source,root,relative,digest FROM catalog_matched
   WHERE account=OLD.account AND peer=CAST(OLD.peer AS INTEGER) AND message=OLD.message AND media=OLD.media AND path=OLD.path);
END;
CREATE TRIGGER catalog_change_receipt BEFORE UPDATE ON receipts BEGIN
 UPDATE catalog_files SET missing=1 WHERE (resource,version,source,root,relative,digest) IN
  (SELECT resource,version,source,root,relative,digest FROM catalog_matched
   WHERE account=OLD.account AND peer=CAST(OLD.peer AS INTEGER) AND message=OLD.message AND media=OLD.media AND path=OLD.path);
END;
"#;

#[derive(Clone, PartialEq)]
struct Binding {
    id: i64,
    attempt: i64,
    copy: String,
    task_root: String,
    path: String,
    bytes: i64,
    digest: String,
}

fn binding(db: &Connection, t: Ticket, k: &FileKey) -> Result<Option<Binding>> {
    let (_, root) = scope(db, t)?;
    if k.key.item != 0 {
        return Ok(None);
    }
    Ok(db.query_row(
        "SELECT c.local_id,c.attempt,c.receipt_copy,c.task_root,c.path,c.bytes,c.digest
         FROM catalog_matched c JOIN catalog_files f USING(resource,version,source,root,relative,digest)
         WHERE c.account=? AND c.peer=? AND c.message=? AND c.media=? AND c.version=? AND c.root=?",
        params![t.account,t.peer,k.key.message,k.source,k.version,root],
        |r| Ok(Binding { id:r.get(0)?,attempt:r.get(1)?,copy:r.get(2)?,task_root:r.get(3)?,path:r.get(4)?,bytes:r.get(5)?,digest:r.get(6)? }),
    ).optional()?)
}

pub(crate) struct Playback {
    pub file: std::fs::File,
    ticket: Ticket,
    key: FileKey,
    receipt: Binding,
    generation: i64,
    modified: std::time::SystemTime,
}

impl Playback {
    pub(super) fn image(
        &self,
        db: &Store,
        account: i64,
        root: &str,
    ) -> std::result::Result<String, &'static str> {
        let (path, _) = self.validate(db, account, root).ok_or("本地引用已变化")?;
        let image = crate::media::render_thumb(path, &self.receipt.digest, true)?;
        self.validate(db, account, root).ok_or("本地引用已变化")?;
        Ok(image)
    }

    pub(crate) fn validate(&self, db: &Store, account: i64, root: &str) -> Option<(&Path, u64)> {
        if account != self.ticket.account
            || root != self.receipt.task_root
            || self.file.metadata().ok()?.modified().ok()? != self.modified
        {
            return None;
        }
        let (mut t, k, expected, generation) = (
            self.ticket,
            self.key.clone(),
            self.receipt.clone(),
            self.generation,
        );
        let valid = db
            .call(move |c| {
                let tx = c.transaction()?;
                let current: i64 =
                    tx.query_row("SELECT generation FROM login_generation", [], |r| r.get(0))?;
                if current != generation {
                    return Ok(false);
                }
                // New page commits are harmless. A changed root epoch is not.
                t.revision = tx.query_row(
                    "SELECT revision FROM catalog_groups WHERE account=? AND peer=?",
                    params![account, t.peer],
                    |r| r.get(0),
                )?;
                Ok(binding(&tx, t, &k)?.as_ref() == Some(&expected))
            })
            .ok()?;
        valid.then_some((Path::new(&self.receipt.path), self.receipt.bytes as u64))
    }
}

impl Store {
    /// Resolve on demand, never for each card. Recheck the lease after hashing
    /// outside the DB worker; a queue tombstone can be reused with the same rowid.
    pub fn catalog_local_id(&self, t: Ticket, k: FileKey) -> Result<Option<i64>> {
        Ok(self.catalog_playback(t, k)?.map(|p| p.receipt.id))
    }
    pub(crate) fn catalog_playback(&self, t: Ticket, k: FileKey) -> Result<Option<Playback>> {
        let (before, k, generation) = self.call(move |db| {
            Ok((
                binding(db, t, &k)?,
                k,
                db.query_row("SELECT generation FROM login_generation", [], |r| {
                    r.get::<_, i64>(0)
                })?,
            ))
        })?;
        let Some(before) = before else {
            return Ok(None);
        };
        let Some(file) = self.catalog_open_local(t, k.clone())? else {
            return Ok(None);
        };
        let modified = file
            .metadata()
            .and_then(|m| m.modified())
            .map_err(|_| Error::StalePage)?;
        if crate::media::checked(&before.task_root, &before.path, before.bytes as u64).is_err() {
            return Ok(None);
        }
        self.call(move |db| {
            let same_generation: i64 =
                db.query_row("SELECT generation FROM login_generation", [], |r| r.get(0))?;
            Ok(
                (same_generation == generation && binding(db, t, &k)?.as_ref() == Some(&before))
                    .then_some(Playback {
                        file,
                        ticket: t,
                        key: k,
                        receipt: before,
                        generation,
                        modified,
                    }),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::fs;

    fn fixture() -> (tempfile::TempDir, Store, Ticket) {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("index.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, dir.path()).unwrap();
        let t = db.catalog_ticket(1, -10).unwrap();
        (dir, db, t)
    }
    fn key(version: &str, source: &str) -> FileKey {
        FileKey {
            key: Key {
                message: 1,
                item: 0,
            },
            version: version.into(),
            source: source.into(),
        }
    }
    fn index(db: &Store, t: Ticket, version: &str, sources: &[&str]) -> Ticket {
        db.catalog_commit(
            t,
            Page {
                account: t.account,
                peer: t.peer,
                cursor: None,
                scanned: Span { lo: 1, hi: 1 },
                resources: vec![Resource {
                    key: key(version, version).key,
                    published: 1,
                    kind: Kind::Video,
                    title: "fixture".into(),
                    origin: t.peer.to_string(),
                    version: version.into(),
                    sources: sources
                        .iter()
                        .map(|s| Source {
                            source: s.to_string(),
                            quality: "720p".into(),
                        })
                        .collect(),
                }],
            },
        )
        .unwrap()
    }
    fn finish(db: &Store, root: &Path, source: &str) -> i64 {
        finish_file(db, root, source, "clip.mp4", b"abc")
    }
    fn finish_file(db: &Store, root: &Path, source: &str, name: &str, bytes: &[u8]) -> i64 {
        let path = root.join(name);
        fs::write(&path, bytes).unwrap();
        let root = root.to_str().unwrap().to_owned();
        let row =
            json!({"peer":"-10","message_id":1,"media_id":source,"size":bytes.len(),"path":name});
        // Preserve the old fixed-path fixture across the destination schema upgrade.
        assert_eq!(
            db.enqueue_legacy_fixture(1, root.clone(), vec![row])
                .unwrap(),
            1
        );
        let job = db.claim_next(1, root).unwrap().unwrap();
        let id = job.id;
        let hash: String = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let receipt = json!({"file":path.canonicalize().unwrap(),"sha256":hash,"bytes":bytes.len(),"reused":0,"ms":1});
        assert!(db.complete_job(job, receipt).unwrap());
        id
    }
    fn local(db: &Store, t: Ticket) -> Local {
        db.catalog_list(t, None, None, 1).unwrap()[0].local.clone()
    }

    #[test]
    fn local_image_requires_a_live_verified_receipt_even_after_cache_hit() {
        let (dir, db, t) = fixture();
        let t = index(&db, t, "photo:1", &["photo:1"]);
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image::RgbImage::new(360, 260))
            .unwrap();
        finish_file(&db, dir.path(), "photo:1", "photo.jpg", &jpeg);
        let root = dir.path().to_str().unwrap();
        let lease = db
            .catalog_playback(t, key("photo:1", "photo:1"))
            .unwrap()
            .unwrap();
        let image = lease.image(&db, 1, root).unwrap();
        assert!(image.starts_with("data:image/jpeg;base64,"));
        assert!(lease.image(&db, 2, root).is_err());
        assert!(lease.image(&db, 1, "other").is_err());
        db.call(|db| {
            db.execute("DELETE FROM receipts", [])?;
            Ok(())
        })
        .unwrap();
        assert!(lease.image(&db, 1, root).is_err());
        assert!(
            db.catalog_playback(t, key("photo:1", "photo:1"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn receipt_first_deleted_visible_after_restart_and_quality_replacement() {
        let (dir, db, t) = fixture();
        let id = finish(&db, dir.path(), "alt");
        let t = index(&db, t, "main", &["main"]);
        assert_eq!(local(&db, t), Local::None);
        let t = index(&db, t, "main", &["main", "alt"]);
        assert_eq!(local(&db, t), Local::Available);
        assert_eq!(db.catalog_list(t, None, None, 1).unwrap()[0].versions, 1);
        let t = index(&db, t, "new", &["new", "alt"]);
        assert_eq!(local(&db, t), Local::None);
        assert_eq!(db.catalog_local_id(t, key("new", "alt")).unwrap(), None);
        let (t, n) = db
            .catalog_review(t, 2, |_, _| Access::Granted, |_| Finding::ConfirmedDeleted)
            .unwrap();
        assert_eq!(n, 1);
        drop(db);
        let db = Store::open(&dir.path().join("index.db")).unwrap();
        let cards = db.catalog_list(t, None, None, 5).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].remote, Remote::Deleted);
        assert_eq!(cards[0].versions, 2);
        assert_eq!(
            db.catalog_local_id(t, key("main", "alt")).unwrap(),
            Some(id)
        );
    }

    #[test]
    fn catalog_first_scoped_and_same_size_tamper_rejected() {
        let (dir, db, t) = fixture();
        let t = index(&db, t, "main", &["main"]);
        db.register(2, "b".repeat(64)).unwrap();
        db.catalog_select_root(2, dir.path()).unwrap();
        let other = index(&db, db.catalog_ticket(2, -10).unwrap(), "main", &["main"]);
        let group = index(&db, db.catalog_ticket(1, -11).unwrap(), "main", &["main"]);
        let id = finish(&db, dir.path(), "main");
        let k = key("main", "main");
        for x in [other, group] {
            assert_eq!(local(&db, x), Local::None);
            assert_eq!(db.catalog_local_id(x, k.clone()).unwrap(), None);
        }
        assert_eq!(db.catalog_local_id(t, k.clone()).unwrap(), Some(id));
        fs::write(dir.path().join("clip.mp4"), b"xyz").unwrap();
        assert_eq!(db.catalog_local_id(t, k.clone()).unwrap(), None);
        assert_eq!(local(&db, t), Local::Missing);
        let b = tempfile::tempdir().unwrap();
        fs::write(b.path().join("clip.mp4"), b"abc").unwrap();
        db.catalog_select_root(1, b.path()).unwrap();
        assert!(matches!(
            db.catalog_local_id(t, k.clone()),
            Err(Error::StalePage)
        ));
        let t = db.catalog_ticket(1, -10).unwrap();
        assert_eq!(local(&db, t), Local::OtherDirectory);
        assert_eq!(db.catalog_local_id(t, k).unwrap(), None);
    }

    #[test]
    fn missing_copy_forgery_repair_and_requeue() {
        let (dir, db, t) = fixture();
        let id = finish(&db, dir.path(), "main");
        db.call(|c|{c.execute_batch("CREATE TEMP TABLE saved AS SELECT * FROM receipts; UPDATE receipts SET digest=lower(hex(zeroblob(32)))")?;Ok(())}).unwrap();
        let t = index(&db, t, "main", &["main"]);
        let k = key("main", "main");
        assert_eq!(local(&db, t), Local::None);
        assert_eq!(db.catalog_local_id(t, k.clone()).unwrap(), None);
        db.call(|c| {
            c.execute_batch("DELETE FROM receipts; INSERT INTO receipts SELECT * FROM saved")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(db.catalog_local_id(t, k.clone()).unwrap(), Some(id));
        db.call(|c| {
            c.execute_batch("DELETE FROM receipts")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(local(&db, t), Local::Missing);
        assert_eq!(db.catalog_local_id(t, k.clone()).unwrap(), None);
        db.call(|c| {
            c.execute_batch("UPDATE tasks SET state='removed'")?;
            Ok(())
        })
        .unwrap();
        // The tombstone is now re-enqueued by the current allocator, not imported a second time.
        let root = dir.path().to_str().unwrap().to_owned();
        let row = json!({"peer":"-10","message_id":1,"media_id":"main","size":3,"path":"clip.mp4"});
        assert_eq!(db.enqueue(1, root.clone(), vec![row]).unwrap(), 1);
        let job = db.claim_next(1, root).unwrap().unwrap();
        assert_eq!(job.id, id);
        let new_file = dir.path().join(job.row["path"].as_str().unwrap());
        assert!(!new_file.exists());
        fs::write(&new_file, b"abc").unwrap();
        let receipt = json!({"file":new_file.canonicalize().unwrap(),"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","bytes":3,"reused":0,"ms":1});
        assert!(db.complete_job(job, receipt).unwrap());
        assert_eq!(fs::read(dir.path().join("clip.mp4")).unwrap(), b"abc");
        assert_eq!(db.catalog_local_id(t, k).unwrap(), Some(id));
    }

    #[test]
    fn leased_ranges_use_verified_handle_and_fence_root_receipt_and_release() {
        let (dir, db, t) = fixture();
        let root = dir.path().to_str().unwrap();
        let t = index(&db, t, "main", &["main"]);
        finish(&db, dir.path(), "main");
        let leases = crate::media::video::LocalPlayback::default();
        let open = |t| {
            leases
                .insert(
                    db.catalog_playback(t, key("main", "main"))
                        .unwrap()
                        .unwrap(),
                )
                .unwrap()
        };
        let request = tauri::http::Request::builder()
            .header("range", "bytes=1-2")
            .body(vec![])
            .unwrap();
        let get = |id| leases.read(&db, 1, root, id, "test", &request);
        let id = open(t);
        assert!(leases.read(&db, 2, root, id, "test", &request).is_none());
        assert!(leases.read(&db, 1, "other", id, "test", &request).is_none());
        assert_eq!(get(id).unwrap().status(), 206);
        leases.release(id);
        assert!(get(id).is_none());
        let id = open(t);
        db.catalog_select_root(1, dir.path()).unwrap();
        assert!(get(id).is_none());
        let t = db.catalog_ticket(1, -10).unwrap();
        let id = open(t);
        let t = index(&db, t, "replacement", &["replacement"]);
        let path = dir.path().join("clip.mp4");
        fs::rename(&path, dir.path().join("old.mp4")).unwrap();
        fs::write(&path, b"xyz").unwrap();
        assert_eq!(get(id).unwrap().body(), b"bc");
        assert!(
            db.catalog_playback(t, key("main", "main"))
                .unwrap()
                .is_none()
        );
        db.call(|c| {
            c.execute_batch("DELETE FROM receipts")?;
            Ok(())
        })
        .unwrap();
        assert!(get(id).is_none());
        println!(
            "FIXTURE A6 206 verified=bc replacement=yz rejected; release/account/path/epoch/revocation fenced"
        );
    }

    #[test]
    fn ambiguous_source_before_completion_is_not_a_version() {
        let (dir, db, t) = fixture();
        let t = index(&db, t, "before", &["before", "alt"]);
        let t = index(&db, t, "after", &["after", "alt"]);
        finish(&db, dir.path(), "alt");
        for version in ["before", "after"] {
            assert_eq!(db.catalog_local_id(t, key(version, "alt")).unwrap(), None);
        }
        assert!(
            db.catalog_variants(t, key("before", "alt").key)
                .unwrap()
                .iter()
                .all(|s| s.local == Local::None)
        );
    }
}
