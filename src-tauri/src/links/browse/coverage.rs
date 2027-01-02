use super::*;
use crate::storage::Store;
use rusqlite::{OptionalExtension, params};
use std::sync::Arc;

// Only the live resolver supplies the identity. Never accept a path or a
// percentage from the WebView, or match another rendition by size alone.
pub(super) fn destination(db: &Store, owner: i64, root: &str, row: &Value) -> Option<PathBuf> {
    let peer = row["peer"].as_str()?.parse::<i64>().ok()?;
    let message = row["message_id"].as_i64()?;
    let media = row["media_id"].as_str()?.to_owned();
    let size = row["size"].as_i64()?;
    let directory = root.to_owned();
    let relative: String = db.call(move |conn| {
        Ok(conn.query_row("SELECT relative FROM tasks WHERE account=? AND root=? AND peer=? AND message=? AND media=? AND bytes=? AND state NOT IN ('cancelled','removed','completed')",
            params![owner,directory,peer,message,media,size], |r| r.get(0)).optional()?)
    }).ok()??;
    let root = std::path::Path::new(root);
    if !root.is_absolute() || crate::storage::queue::occupied(root, &relative).ok()? {
        return None;
    }
    Some(root.join(relative))
}

pub(super) struct Source {
    path: PathBuf,
    owner: u64,
    row: Value,
    reader: std::sync::OnceLock<checkpoint::Checkpoint>,
}
impl Source {
    pub(super) fn new(path: PathBuf, owner: u64, row: &Value) -> Arc<Self> {
        Arc::new(Self {
            path,
            owner,
            row: row.clone(),
            reader: Default::default(),
        })
    }
    // Queue activation can precede creation of the checkpoint pair.
    pub(super) fn reader(&self) -> Option<&checkpoint::Checkpoint> {
        if self.reader.get().is_none() {
            let _ = self
                .reader
                .set(checkpoint::open(&self.path, self.owner, &self.row)?);
        }
        self.reader.get()
    }
}

fn current(id: i64, owner: i64, root: &str) -> Option<Arc<Source>> {
    let session = SESSION.lock().ok()?;
    let player = session.player.as_ref()?;
    if player.id != id || player.owner != owner as u64 || player.root.to_str()? != root {
        return None;
    }
    player.source.clone()
}

#[tauri::command]
pub async fn playback_coverage(app: tauri::AppHandle, id: i64) -> Option<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, owner, root) = download::context(&app).ok()?;
        let source = current(id, owner, &root)?;
        let ranges = source.reader()?.ranges();
        let (_, active, directory) = download::context(&app).ok()?;
        if !Arc::ptr_eq(&source, &current(id, active, &directory)?) {
            return None;
        }
        Some(json!({"size":source.row["size"], "ranges":ranges}))
    })
    .await
    .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destination_is_exact_and_never_uses_an_existing_output() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("queue.db")).unwrap();
        let root = tmp.path().to_str().unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        let row = json!({"peer":"-7","message_id":9,"media_id":"document:12","size":3,"layout":"{group}/{file}","path":"-7/9_document_12.mp4"});
        db.enqueue(1, root.into(), vec![row.clone()]).unwrap();
        let path = destination(&db, 1, root, &row).unwrap();
        assert!(path.starts_with(tmp.path()));
        assert!(destination(&db, 2, root, &row).is_none());
        assert!(destination(&db, 1, "other", &row).is_none());
        for (field, value) in [
            ("peer", json!("-8")),
            ("message_id", json!(8)),
            ("media_id", json!("document:13")),
            ("size", json!(4)),
        ] {
            let mut other = row.clone();
            other[field] = value;
            assert!(destination(&db, 1, root, &other).is_none());
        }
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"abc").unwrap();
        assert!(destination(&db, 1, root, &row).is_none());
    }
}
