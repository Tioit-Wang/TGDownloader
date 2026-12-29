//! Bounded JPEG cover fetch for one exact message media version. Protection,
//! dialog identity and version membership are re-checked from a fresh message
//! resolution before any bytes are read (see telegram::cover::source).
use super::Service;
use crate::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tdl_rust::{telegram::cover, user::canonical};

const MAX_SIZE: u64 = 8u64 << 30;
const PART: usize = 128 * 1024;

fn geometry(peer: &str, message_id: i32, media_id: &str, size: u64) -> Result<()> {
    if canonical(peer).is_err() {
        return Err("invalid_peer");
    }
    if message_id <= 0 {
        return Err("invalid_media");
    }
    let (kind, id) = media_id.split_once(':').ok_or("invalid_media")?;
    if !matches!(kind, "photo" | "document") || canonical(id).map_or(true, |id| id <= 0) {
        return Err("invalid_media");
    }
    if size == 0 || size > MAX_SIZE {
        return Err("invalid_size");
    }
    Ok(())
}

pub(super) async fn read(
    service: &Service<'_>,
    id: u64,
    peer: &str,
    message_id: i32,
    media_id: &str,
    size: u64,
) -> Result<Value> {
    geometry(peer, message_id, media_id, size)?;
    let peer_id = canonical(peer)?;
    let d = service.user.resolve(peer).await?;
    if d.chat.id != peer {
        return Err("wrong_peer");
    }
    if d.chat.protected {
        return Err("content_protected");
    }
    let source = tdl_rust::telegram::cover::source(
        service.user.client,
        service.user.pool,
        d.reference,
        message_id,
        media_id,
        size,
    )
    .await?;
    if source.dialog_id() != Some(peer_id)
        || source.identity != format!("{media_id}#cover")
        || source.size == 0
        || source.size > cover::LIMIT as u64
    {
        return Err("media_changed");
    }
    let total = source.size as usize;
    let input = service.backend.open(id, &source).await?;
    let mut data = Vec::with_capacity(total);
    let mut offset = 0usize;
    while offset < total {
        // desktop-download reads require 128 KiB aligned offsets and a final
        // chunk ending exactly at the declared total.
        let len = (total - offset).min(PART);
        service.backend.admit(len).await;
        let chunk = input.read(offset as u64, len).await?;
        if chunk.len() != len {
            return Err("cover_incomplete");
        }
        data.extend_from_slice(&chunk);
        offset += len;
    }
    if data.len() != total || !cover::valid(&data) {
        return Err("invalid_cover");
    }
    Ok(json!({"data": STANDARD.encode(&data)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_bounded_and_canonical() {
        assert!(geometry("-1001", 1, "document:7", 1).is_ok());
        assert!(geometry("-1001", 1, "photo:7", 900).is_ok());
        for (peer, id, media, size) in [
            ("me", 1, "document:7", 1),
            ("-0", 1, "document:7", 1),
            ("-1001", 0, "document:7", 1),
            ("-1001", 1, "video:7", 1),
            ("-1001", 1, "document:0", 1),
            ("-1001", 1, "document:07", 1),
            ("-1001", 1, "document:7", 0),
            ("-1001", 1, "document:7", MAX_SIZE + 1),
        ] {
            assert!(
                geometry(peer, id, media, size).is_err(),
                "{peer} {id} {media} {size}"
            );
        }
        let encoded = STANDARD.encode(vec![0u8; cover::LIMIT]);
        let frame = serde_json::to_vec(&json!({"data": encoded})).unwrap();
        assert!(frame.len() + 128 <= 1024 * 1024);
    }
}
