//! Bounded JPEG cover fetch for one exact message media version. Protection,
//! dialog identity and version membership are re-checked from a fresh message
//! resolution before any bytes are read (see telegram::cover::source).
use super::Service;
use crate::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tdl_rust::{
    telegram::{cover, photo},
    user::canonical,
};

const MAX_SIZE: u64 = 8u64 << 30;
use desktop_download::PART;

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
    request: Option<photo::Request>,
) -> Result<Value> {
    geometry(peer, message_id, media_id, size)?;
    let request = request.unwrap_or_default();
    request.validate()?;
    let peer_id = canonical(peer)?;
    let d = service.user.resolve(peer).await?;
    if d.chat.id != peer {
        return Err("wrong_peer");
    }
    if d.chat.protected {
        return Err("content_protected");
    }
    let (source, plan) = tdl_rust::telegram::cover::source(
        service.user.client,
        service.user.pool,
        d.reference,
        message_id,
        media_id,
        size,
        request,
    )
    .await?;
    if source.dialog_id() != Some(peer_id)
        || source.identity != format!("{media_id}#cover")
        || source.size == 0
        || plan
            .as_ref()
            .map_or(source.size > cover::LIMIT as u64, |p| {
                p.declared as u64 != source.size || p.target > cover::LIMIT
            })
    {
        return Err("media_changed");
    }
    let total = source.size as usize;
    if let Some(p) = &plan
        && p.cached()
    {
        return plan.unwrap().finish();
    }
    let input = service.backend.open(id, &source).await?;
    let fetch = async |offset: usize, len: usize| {
        service.backend.admit(len).await;
        input.read(offset as u64, len).await
    };
    if let Some(p) = plan {
        return p.transfer(fetch).await;
    }
    thumbnail(total, fetch).await
}

// Count verified file payloads returned to this operation, not RPC framing or retries.
async fn thumbnail(
    total: usize,
    mut fetch: impl AsyncFnMut(usize, usize) -> Result<Vec<u8>>,
) -> Result<Value> {
    let mut data = Vec::with_capacity(total);
    while data.len() < total {
        let len = (total - data.len()).min(PART);
        let chunk = fetch(data.len(), len).await?;
        if chunk.len() != len {
            return Err("cover_incomplete");
        }
        data.extend(chunk);
    }
    if data.len() != total || !cover::valid(&data) {
        return Err("invalid_cover");
    }
    Ok(json!({"data": STANDARD.encode(&data), "fetchedBytes": data.len() as u64}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn thumbnail_counts_returned_chunks_and_rejects_short_reads() {
        // Transport fixture only: this path validates JPEG markers, not pixels.
        let mut data = vec![0; PART + 19];
        data[..2].copy_from_slice(&[255, 216]);
        data[PART + 17..].copy_from_slice(&[255, 217]);
        let mut reads = vec![];
        let reply = thumbnail(data.len(), async |offset, len| {
            reads.push((offset, len));
            Ok(data[offset..offset + len].to_vec())
        })
        .await
        .unwrap();
        assert_eq!(reads, [(0, PART), (PART, 19)]);
        assert_eq!(reply["data"], STANDARD.encode(&data));
        assert_eq!(reply["fetchedBytes"].as_u64(), Some(data.len() as u64));
        println!(
            "FIXTURE A3 thumbnail offsets+lengths={reads:?} fetched={}",
            reply["fetchedBytes"]
        );
        assert_eq!(
            thumbnail(4, async |_, _| Ok(vec![0; 3])).await,
            Err("cover_incomplete")
        );
    }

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
