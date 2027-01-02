//! Stream one aligned 128 KiB video part through the shared sealed preview cache.
use super::{Service, sparse::Media};
use crate::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::path::Path;
use tdl_rust::user::canonical;

// The worker is scoped to one account and one playback session. Never persist file references.
pub(super) struct Cached<'a> {
    key: (i64, i32, String, u64),
    at: std::time::Instant,
    source: std::rc::Rc<tdl_rust::telegram::Source<'a>>,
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

// Stop before the first cache hit. The transport accepts 1, 2 or 4 pieces
// or an arbitrary short EOF tail. Only the leading piece goes over IPC.
fn missing_prefix(bytes: usize, first_hit: Option<usize>) -> usize {
    let n = first_hit.unwrap_or(bytes).min(bytes);
    if n == bytes || n <= 2 * PART as usize { n } else { 2 * PART as usize }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn read(
    service: &Service<'_>,
    id: u64,
    peer: &str,
    message_id: i32,
    media_id: &str,
    size: u64,
    offset: u64,
    sequential: bool,
) -> Result<Value> {
    let len = geometry(peer, message_id, media_id, size, offset)?;
    let key = (canonical(peer)?, message_id, media_id.to_owned(), size);
    let started = std::time::Instant::now();
    let elapsed = || started.elapsed().as_millis() as u64;
    let mut cached = service.video.lock().await;
    let locked = elapsed();
    if cached
        .as_ref()
        .is_none_or(|entry| entry.key != key || entry.at.elapsed().as_secs() >= 30)
    {
        *cached = None;
        let d = service.user.resolve(peer).await?;
        if d.chat.id != peer {
            return Err("wrong_peer");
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
            source: std::rc::Rc::new(source),
        });
    }
    // Hold the validated source, not its lookup mutex, while waiting on network.
    let source = cached.as_ref().ok_or("invalid_media")?.source.clone();
    let validated = elapsed();
    drop(cached);
    let source = source.as_ref();
    // A sealed part is not an access grant. Only overlapping fills serialize.
    let media = Media::new(service.user.id, peer, message_id, media_id, size);
    let window = if sequential && media.is_some() {
        (size - offset).min(4 * PART) as usize
    } else { len };
    let guards = match media {
        Some(key) => service.download_window.claim_preview(key, offset, window).await,
        None => Vec::new(),
    };
    service.user.pool.check_session()?;
    let claimed = elapsed();
    if let Some(data) = media.and_then(|key| service.download_window.get(key, offset)) {
        return Ok(json!({"data": STANDARD.encode(data), "fetchedBytes": 0,
            "timing": [locked, validated, claimed]}));
    }
    // A timeout may still consume a published memory hit, never start a second RPC.
    if media.is_some() && guards.is_empty() { return Err("timeout"); }
    // Cumulative milliseconds: source lock, validation, fill lock, disk miss,
    // backend open, pacing, network, publication. Disk hits skip the fetch closure.
    let mut milestones = vec![locked, validated, claimed];
    let mut count = len;
    let (data, fetched) = part(media, &service.preview_dir, offset, len, async || {
        if window > len && let Some(key) = media && !guards.is_empty() {
            let next = service.download_window.lookup(key, &service.preview_dir, offset + PART, window - len).await;
            count = missing_prefix(window, next.first().map(|(at, _)| (*at - offset) as usize));
        }
        milestones.push(elapsed());
        let input = service.backend.open(id, source).await?;
        milestones.push(elapsed());
        service.backend.admit_preview(count).await;
        milestones.push(elapsed());
        let data = input.read(offset, count).await?;
        milestones.push(elapsed());
        service.user.pool.check_session()?;
        if data.len() != count { return Err("size_mismatch"); }
        if count > len && let Some(key) = media {
            service.download_window.publish(key, offset + PART, &data[len..]);
            for (i, chunk) in data[len..].chunks(PART as usize).enumerate() {
                key.store(&service.preview_dir, offset + (i as u64 + 1) * PART, chunk).await;
            }
        }
        Ok((data[..len].to_vec(), input.fetched()))
    })
    .await?;
    service.user.pool.check_session()?;
    if let Some(key) = media {
        service.download_window.publish(key, offset, &data);
    }
    milestones.push(elapsed());
    Ok(json!({"data": STANDARD.encode(data), "fetchedBytes": fetched, "filled": count, "timing": milestones}))
}

async fn part(
    media: Option<Media>,
    dir: &Path,
    offset: u64,
    len: usize,
    fetch: impl AsyncFnOnce() -> Result<(Vec<u8>, u64)>,
) -> Result<(Vec<u8>, u64)> {
    if let Some(media) = media
        && let Some((_, data)) = media.lookup(dir, offset, len).await.pop()
    {
        return Ok((data, 0));
    }
    let (data, fetched) = fetch().await?;
    if data.len() != len {
        return Err("size_mismatch");
    }
    if let Some(media) = media {
        media.store(dir, offset, &data).await;
    }
    Ok((data, fetched))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequential_reads_stop_at_hits_and_keep_short_tails() {
        let p = PART as usize;
        assert_eq!(missing_prefix(4*p, None), 4*p);
        assert_eq!(missing_prefix(4*p, Some(p)), p);
        assert_eq!(missing_prefix(4*p, Some(3*p)), 2*p);
        assert_eq!(missing_prefix(2*p+17, None), 2*p+17);
    }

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

    #[cfg(windows)]
    #[tokio::test]
    async fn hover_a_b_a_reuses_sealed_ranges_and_fetches_only_holes() {
        let dir = std::env::temp_dir().join(format!("hover-replay-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let n = PART as usize;
        // One part per second for a minute. B occupies non-overlapping slots.
        let a = || Media::new(1, "-2", 3, "document:4", 100 * PART);
        let b = Media::new(1, "-2", 4, "document:5", 100 * PART);
        for i in 0..60 {
            let (_, fetched) = part(a(), &dir, i * PART, n, async || {
                Ok((vec![i as u8; n], PART))
            })
            .await
            .unwrap();
            assert_eq!(fetched, PART);
        }
        part(b, &dir, 0, n, async || Ok((vec![99; n], PART)))
            .await
            .unwrap();
        // No player, transport or in-memory block survives re-entry.
        for i in 0..60 {
            let (data, fetched) = part(a(), &dir, i * PART, n, async || Err("unexpected_fetch"))
                .await
                .unwrap();
            assert_eq!(data, vec![i as u8; n]);
            assert_eq!(fetched, 0);
        }
        let (_, fetched) = part(a(), &dir, 60 * PART, n, async || Ok((vec![60; n], PART)))
            .await
            .unwrap();
        assert_eq!(fetched, PART);
        for other in [
            Media::new(2, "-2", 3, "document:4", 100 * PART),
            Media::new(1, "-3", 3, "document:4", 100 * PART),
            Media::new(1, "-2", 4, "document:4", 100 * PART),
            Media::new(1, "-2", 3, "document:5", 100 * PART),
            Media::new(1, "-2", 3, "document:4", 100 * PART + 1),
        ] {
            assert_eq!(
                part(other, &dir, 0, n, async || Err("offline")).await,
                Err("offline")
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
