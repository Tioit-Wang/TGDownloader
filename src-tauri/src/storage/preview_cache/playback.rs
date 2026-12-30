//! The engine owns these sealed slots. Observe identities, never copy payloads.
use super::*;
use serde_json::Value;

pub(crate) const PLAYBACK_SCHEMA: &str = "CREATE TABLE preview_slots(
 account INTEGER NOT NULL, slot INTEGER NOT NULL CHECK(slot BETWEEN 0 AND 511),
 peer INTEGER NOT NULL, header BLOB NOT NULL CHECK(length(header)=32),
 PRIMARY KEY(account,slot)) STRICT;";
const PART: u64 = 128 * 1024;

// Keep in sync with engine/sparse.rs Media::{new,block}. A successful stream
// reply does NOT imply a successful best-effort slot write.
fn identity(account: i64, row: &Value, offset: u64) -> Option<(i64, i64, Vec<u8>)> {
    let peer = row["peer"].as_str()?.parse::<i64>().ok()?;
    let message = i32::try_from(row["message_id"].as_i64()?).ok()?;
    let document = row["media_id"]
        .as_str()?
        .strip_prefix("document:")?
        .parse::<i64>()
        .ok()?;
    let size = row["size"].as_u64()?;
    if account <= 0
        || peer == 0
        || message <= 0
        || document <= 0
        || size > 8 << 30
        || offset >= size
        || !offset.is_multiple_of(PART)
    {
        return None;
    }
    let key = Sha256::new()
        .chain_update(b"preview-document-v1\0")
        .chain_update(account.to_le_bytes())
        .chain_update(peer.to_le_bytes())
        .chain_update(message.to_le_bytes())
        .chain_update(document.to_le_bytes())
        .chain_update(size.to_le_bytes())
        .finalize();
    let base = u64::from_le_bytes(key[..8].try_into().ok()?);
    let slot = base.wrapping_add(offset / PART) % 512;
    let header = Sha256::new()
        .chain_update(key)
        .chain_update(offset.to_le_bytes())
        .finalize();
    Some((peer, slot as i64, header.to_vec()))
}

pub(crate) fn observe_playback(db: &Store, account: i64, row: &Value, offset: u64) {
    let Some((peer, slot, header)) = identity(account, row, offset) else {
        return;
    };
    let _ = db.call(move |c| {
        generation(c, account)?;
        c.execute(
            "INSERT INTO preview_slots VALUES(?,?,?,?) ON CONFLICT(account,slot)
            DO UPDATE SET peer=excluded.peer,header=excluded.header WHERE header<>excluded.header",
            params![account, slot, peer, header],
        )?;
        Ok(())
    });
}

fn inspect(path: &Path) -> Option<([u8; 32], u64)> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || !(33..=PART + 4096).contains(&meta.len()) {
        return None;
    }
    let mut f = File::open(path).ok()?;
    let mut header = [0; 32];
    f.read_exact(&mut header).ok()?;
    Some((header, f.metadata().ok()?.len()))
}

impl Cache {
    pub(super) fn playback_usage(&self) -> Result<Vec<manage::Row>> {
        // Same private workdir as Profile::acquire(data, NonZeroU64::MIN).
        // Never follow a redirected component or enumerate unrelated files.
        let mut dir = self.base.canonicalize().map_err(|_| IO)?;
        for name in ["engine-v1", "1", ".telegram_media_downloader", "default"] {
            dir.push(name);
            match dir.symlink_metadata() {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
                Ok(m) if m.is_dir() && dir.canonicalize().ok().as_ref() == Some(&dir) => (),
                _ => return Err(IO),
            }
        }
        let slots = self.query(|db, id| {
            let mut stmt =
                db.prepare("SELECT slot,peer,header FROM preview_slots WHERE account=?")?;
            Ok(stmt
                .query_map([id], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        (r.get::<_, i64>(1)?, r.get::<_, Vec<u8>>(2)?),
                    ))
                })?
                .collect::<rusqlite::Result<HashMap<_, _>>>()?)
        })?;
        let mut groups = BTreeMap::new();
        for slot in 0..512 {
            let Some((header, bytes)) = inspect(&dir.join(format!(".preview-v1-{slot:03x}")))
            else {
                continue;
            };
            let peer = slots
                .get(&slot)
                .filter(|(_, h)| h.as_slice() == header)
                .map_or_else(|| "unassigned".to_owned(), |(peer, _)| peer.to_string());
            let row = groups.entry(peer.clone()).or_insert(manage::Row {
                peer,
                category: "playback".into(),
                bytes: 0,
                shared: 0,
                count: 0,
            });
            row.bytes += bytes;
            row.count += 1;
        }
        self.query(|_, _| Ok(()))?;
        Ok(groups.into_values().collect())
    }
}
