//! Stream one aligned 128 KiB video part and opportunistically seal it for download.
use super::Service;
use crate::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tdl_rust::user::canonical;

// The worker is scoped to one account and one playback session. Never persist file references.
pub(super) struct Cached<'a> {
    key: (i64, i32, String, u64),
    at: std::time::Instant,
    source: tdl_rust::telegram::Source<'a>,
}

pub(super) const PART: u64 = 128 * 1024;
const MAX_SIZE: u64 = 8u64 << 30;

fn geometry(peer: &str, message_id: i32, media_id: &str, size: u64, offset: u64) -> Result<usize> {
    if canonical(peer).is_err() {
        return Err("invalid_peer");
    }
    if message_id <= 0 {
        return Err("invalid_media");
    }
    let (kind, id) = media_id.split_once(':').ok_or("invalid_media")?;
    if kind != "document" || canonical(id).map_or(true, |id| id <= 0) {
        return Err("invalid_media");
    }
    if size == 0 || size > MAX_SIZE {
        return Err("invalid_size");
    }
    if !offset.is_multiple_of(PART) || offset >= size {
        return Err("invalid_offset");
    }
    Ok((size - offset).min(PART) as usize)
}

pub(super) async fn read(
    service: &Service<'_>,
    id: u64,
    peer: &str,
    message_id: i32,
    media_id: &str,
    size: u64,
    offset: u64,
) -> Result<Value> {
    let len = geometry(peer, message_id, media_id, size, offset)?;
    let key = (canonical(peer)?, message_id, media_id.to_owned(), size);
    let mut cached = service.video.lock().await;
    if cached
        .as_ref()
        .is_none_or(|entry| entry.key != key || entry.at.elapsed().as_secs() >= 30)
    {
        *cached = None;
        let d = service.user.resolve(peer).await?;
        if d.chat.id != peer {
            return Err("wrong_peer");
        }
        if d.chat.protected {
            return Err("content_protected");
        }
        let source = tdl_rust::telegram::video::source(
            service.user.client,
            service.user.pool,
            d.reference,
            message_id,
            media_id,
            size,
        )
        .await?;
        if source.dialog_id() != Some(key.0) || source.identity != media_id || source.size != size {
            return Err("media_changed");
        }
        *cached = Some(Cached {
            key,
            at: std::time::Instant::now(),
            source,
        });
    }
    let source = &cached.as_ref().ok_or("invalid_media")?.source;
    let input = service.backend.open(id, source).await?;
    service.backend.admit_preview(len).await;
    let data = input.read(offset, len).await?;
    if data.len() != len {
        return Err("size_mismatch");
    }
    if let Some(media) =
        super::sparse::Media::new(service.user.id, peer, message_id, media_id, size)
    {
        media.store(&service.preview_dir, offset, &data).await;
    }
    Ok(json!({"data": STANDARD.encode(data)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligned_parts_and_tail_are_bounded() {
        let n = PART;
        assert_eq!(geometry("-1001", 1, "document:7", n + 9, 0), Ok(n as usize));
        assert_eq!(geometry("-1001", 1, "document:7", n + 9, n), Ok(9));
        for (peer, id, media, size, offset) in [
            ("me", 1, "document:7", n, 0),
            ("-0", 1, "document:7", n, 0),
            ("-1001", 0, "document:7", n, 0),
            ("-1001", 1, "photo:7", n, 0),
            ("-1001", 1, "document:0", n, 0),
            ("-1001", 1, "document:07", n, 0),
            ("-1001", 1, "document:7", 0, 0),
            ("-1001", 1, "document:7", MAX_SIZE + 1, 0),
            ("-1001", 1, "document:7", n, 1),
            ("-1001", 1, "document:7", n, n),
            ("-1001", 1, "document:7", n + 9, 2 * n),
        ] {
            assert!(
                geometry(peer, id, media, size, offset).is_err(),
                "{peer} {id} {media} {size} {offset}"
            );
        }
        let encoded = STANDARD.encode(vec![0u8; PART as usize]);
        assert!(encoded.len() + 32 < 1024 * 1024);
    }
}
