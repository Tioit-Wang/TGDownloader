//! Destination identity is independent of the current primary video, caption,
//! date and quality labels. The catalog and queue currently support item 0 only.
use super::*;
use sha2::{Digest, Sha256};
use std::{io::ErrorKind, path::Path};

fn safe(path: &str) -> bool {
    !path.contains(['\\', ':', '\0'])
        && path.encode_utf16().count() <= 220
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part.to_ascii_lowercase().starts_with(".tdl-")
                && part.encode_utf16().count() <= 120
        })
}

pub(crate) fn allocated_path(account: i64, row: &Value, slot: u8) -> Result<String> {
    let peer = row["peer"]
        .as_str()
        .and_then(|p| p.parse::<i64>().ok())
        .ok_or(Error::StalePage)?;
    let message = row["message_id"].as_i64().ok_or(Error::StalePage)?;
    let source = row["media_id"].as_str().ok_or(Error::StalePage)?;
    let base = row["path"].as_str().ok_or(Error::StalePage)?;
    if account <= 0
        || peer == 0
        || message <= 0
        || source.is_empty()
        || !safe(base)
        || row.get("item").is_some_and(|v| v != 0)
        || row["catalog"].get("item").is_some_and(|v| v != 0)
    {
        return Err(Error::StalePage);
    }
    let mut h = Sha256::new();
    h.update(b"tdl-output-v1\0");
    for key in [account, peer, message, 0] {
        h.update(key.to_be_bytes());
    }
    h.update(source.as_bytes());
    let hash = h.finalize();
    let tag = u128::from_be_bytes(hash[..16].try_into().unwrap());
    let (stem, ext) = base
        .rsplit_once('.')
        .filter(|(_, ext)| !ext.contains('/'))
        .map_or((base, ""), |(stem, _)| (stem, &base[stem.len()..]));
    let path = format!("{stem}-{tag:032x}-{slot:02x}{ext}");
    if !safe(&path) {
        return Err(Error::StalePage);
    }
    Ok(path)
}

// Probe from the trusted root outwards. Never follow a link to inspect another
// directory, and count dangling symlinks and directories as occupied leaves.
pub(crate) fn occupied(root: &Path, relative: &str) -> Result<bool> {
    if !safe(relative) {
        return Err(Error::StalePage);
    }
    let mut path = root.to_owned();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        match path.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
            Ok(_) if parts.peek().is_none() => return Ok(true),
            Ok(m) if m.is_dir() && !m.is_symlink() => {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if m.file_attributes() & 0x400 != 0 {
                        // FILE_ATTRIBUTE_REPARSE_POINT
                        return Err(Error::StalePage);
                    }
                }
            }
            _ => return Err(Error::StalePage),
        }
    }
    Err(Error::StalePage)
}

pub(super) fn allocate(
    tx: &rusqlite::Transaction<'_>,
    account: i64,
    root: &str,
    row: &Value,
) -> Result<(String, u8)> {
    let mut reserved = tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM tasks
        WHERE root=? COLLATE NOCASE AND relative=? COLLATE NOCASE
          AND NOT (account=? AND peer=? AND message=? AND media=?))",
    )?;
    for slot in 0..=u8::MAX {
        let path = allocated_path(account, row, slot)?;
        let taken: bool = reserved.query_row(
            params![
                root,
                path,
                account,
                row["peer"].as_str(),
                row["message_id"].as_i64(),
                row["media_id"].as_str()
            ],
            |r| r.get(0),
        )?;
        if !taken && !occupied(Path::new(root), &path)? {
            return Ok((path, slot));
        }
    }
    Err(Error::StalePage)
}

#[cfg(test)]
impl Store {
    /// Simulate a database populated by the pre-slot queue. Not a download API.
    pub(crate) fn enqueue_legacy_fixture(
        &self,
        account: i64,
        root: String,
        rows: Vec<Value>,
    ) -> Result<usize> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut inserted = 0;
            for row in rows {
                inserted += tx.execute("INSERT INTO tasks(account,peer,message,media,bytes,root,relative,layout,write_authorized)
                    VALUES(?,?,?,?,?,?,?,?,1)", params![account,row["peer"].as_str(),row["message_id"].as_i64(),row["media_id"].as_str(),row["size"].as_i64(),root,row["path"].as_str(),row["layout"].as_str().unwrap_or("{group}/{file}")])?;
            }
            tx.commit()?;
            Ok(inserted)
        })
    }
}
