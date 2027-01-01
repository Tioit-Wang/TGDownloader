//! Resolve one bounded JPEG cover for a message version. Video covers (large
//! JPEG photos attached to a video) and document thumbnails are ranked
//! by declared byte size inside the 720 KiB raw budget (base64 stays below the
//! 1 MiB IPC frame limit). Both fresh and prepared messages follow the same
//! identity, version and expiry checks before any file read.
use super::{
    Reference, Source, metadata_rpc, photo,
    selection::{self, Selected},
};
use crate::{Result, connections::FilePool};
use grammers_client::{
    Client,
    tl::{enums as e, types as t},
};
use grammers_session::types::{PeerId, PeerRef};

/// Raw image budget. 720 KiB base64 is 960 KiB, leaving room for the JSON
/// envelope under the 1 MiB IPC frame limit.
pub const LIMIT: usize = 720 * 1024;

#[derive(Clone, Debug)]
struct Candidate {
    bytes: usize,
    width: i32,
    priority: u8,
    location: e::InputFileLocation,
    dc: i32,
}

/// Remote (downloadable) photo/thumb sizes only; inline stripped previews are
/// intentionally left to the existing poster field and cannot satisfy a
/// large-cover request.
fn remote_size(size: &e::PhotoSize) -> Option<(&str, i64, i32)> {
    match size {
        e::PhotoSize::Size(x) if x.size > 0 => Some((&x.r#type, x.size as i64, x.w)),
        e::PhotoSize::Progressive(x) => x
            .sizes
            .last()
            .copied()
            .filter(|n| *n > 0)
            .map(|n| (x.r#type.as_str(), n as i64, x.w)),
        _ => None,
    }
}

fn add_photo(photo: &t::Photo, priority: u8, out: &mut Vec<Candidate>) {
    if photo.id <= 0 {
        return;
    }
    for size in &photo.sizes {
        let Some((kind, bytes, width)) = remote_size(size) else {
            continue;
        };
        if kind.is_empty() {
            continue;
        }
        out.push(Candidate {
            bytes: bytes as usize,
            width,
            priority,
            dc: photo.dc_id,
            location: e::InputFileLocation::InputPhotoFileLocation(t::InputPhotoFileLocation {
                id: photo.id,
                access_hash: photo.access_hash,
                file_reference: photo.file_reference.clone(),
                thumb_size: kind.to_owned(),
            }),
        });
    }
}

fn add_document(doc: &t::Document, priority: u8, out: &mut Vec<Candidate>) {
    if doc.id <= 0 {
        return;
    }
    let Some(thumbs) = &doc.thumbs else {
        return;
    };
    for size in thumbs {
        let Some((kind, bytes, width)) = remote_size(size) else {
            continue;
        };
        if kind.is_empty() {
            continue;
        }
        out.push(Candidate {
            bytes: bytes as usize,
            width,
            priority,
            dc: doc.dc_id,
            location: e::InputFileLocation::InputDocumentFileLocation(
                t::InputDocumentFileLocation {
                    id: doc.id,
                    access_hash: doc.access_hash,
                    file_reference: doc.file_reference.clone(),
                    thumb_size: kind.to_owned(),
                },
            ),
        });
    }
}

fn choose(media: &e::MessageMedia, selected: &Selected, small: bool) -> Result<Candidate> {
    let mut all = Vec::new();
    match selected {
        Selected::Photo(_) => return Err("invalid_media"),
        Selected::Document(doc) => {
            // The message-level video cover is a large JPEG attached by the
            // server; prefer it on equal declared size.
            if let e::MessageMedia::Document(m) = media
                && let Some(e::Photo::Photo(cover)) = &m.video_cover
            {
                add_photo(cover, 0, &mut all);
            }
            add_document(doc, 1, &mut all);
            if small
                && let e::MessageMedia::Document(m) = media
                && selection::playable_video(m, doc)
            {
                // Prefer the cheapest JPEG meeting the grid width. When all
                // are smaller use the widest one, never the stripped preview.
                if let Some(best) = all
                    .iter()
                    .filter(|c| c.bytes <= LIMIT && c.width > 0)
                    .min_by_key(|c| (640 - c.width.min(640), c.bytes, c.priority))
                {
                    return Ok(best.clone());
                }
            }
        }
    }
    if all.is_empty() {
        return Err("no_cover");
    }
    all.into_iter()
        .filter(|c| c.bytes > 0 && c.bytes <= LIMIT)
        .fold(None, |best: Option<Candidate>, item| match best {
            Some(current)
                if (current.bytes, u8::MAX - current.priority)
                    >= (item.bytes, u8::MAX - item.priority) =>
            {
                Some(current)
            }
            _ => Some(item),
        })
        .ok_or("cover_too_large")
}

pub fn valid(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && bytes.len() <= LIMIT
        && bytes.starts_with(&[0xff, 0xd8])
        && bytes.ends_with(&[0xff, 0xd9])
}

/// Only the legacy, unbatched path performs this lookup.
pub async fn lookup(
    client: &Client,
    pool: &FilePool,
    peer: PeerRef,
    message_id: i32,
) -> Result<t::Message> {
    let ids = [message_id];
    let message = metadata_rpc(
        pool,
        "message_rpc_call_fail",
        || client.get_messages_by_id(peer, &ids),
        tokio::time::sleep,
    )
    .await?
    .pop()
    .flatten()
    .ok_or("no_message")?;
    let e::Message::Message(raw) = message.raw else {
        return Err("no_cover");
    };
    Ok(raw)
}

/// Resolve only the supplied message. The #cover suffix also inhibits
/// automatic full-body reference refresh in the file engine.
pub fn source<'a>(
    client: &'a Client,
    pool: &'a FilePool,
    peer: PeerRef,
    message_id: i32,
    media_id: &str,
    size: u64,
    request: photo::Request,
    raw: &t::Message,
    small: bool,
) -> Result<(Source<'a>, Option<photo::Plan>)> {
    selection::check_request(media_id, size)?;
    if message_id <= 0 {
        return Err("invalid_media");
    }
    if raw.id != message_id || PeerId::from(raw.peer_id.clone()) != peer.id {
        return Err("wrong_message");
    }
    if raw.ttl_period.is_some() {
        return Err("content_protected");
    }
    let media = raw.media.as_ref().ok_or("no_cover")?;
    if !matches!(
        media,
        e::MessageMedia::Photo(_) | e::MessageMedia::Document(_)
    ) {
        return Err("no_cover");
    }
    let selected = selection::select(media, media_id, size)?;
    let (candidate, plan) = if let Selected::Photo(p) = &selected {
        let plan = photo::select(&p.sizes, size as usize, request)?;
        let candidate = Candidate {
            bytes: plan.declared,
            width: 0,
            priority: 0,
            dc: p.dc_id,
            location: e::InputFileLocation::InputPhotoFileLocation(t::InputPhotoFileLocation {
                id: p.id,
                access_hash: p.access_hash,
                file_reference: p.file_reference.clone(),
                thumb_size: plan.thumb.clone(),
            }),
        };
        (candidate, Some(plan))
    } else {
        (choose(media, &selected, small)?, None)
    };
    Ok((
        Source::build(
            client,
            pool,
            peer,
            message_id,
            (
                format!("{media_id}#cover"),
                candidate.bytes as u64,
                Reference {
                    location: candidate.location,
                    dc: candidate.dc,
                    revision: 0,
                },
            ),
        ),
        plan,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(id: i64, sizes: Vec<e::PhotoSize>) -> t::Photo {
        t::Photo {
            has_stickers: false,
            id,
            access_hash: 5,
            file_reference: b"p".to_vec(),
            date: 1,
            sizes,
            video_sizes: None,
            dc_id: 2,
        }
    }

    fn size(kind: &str, w: i32, h: i32, bytes: i32) -> e::PhotoSize {
        e::PhotoSize::Size(t::PhotoSize {
            r#type: kind.into(),
            w,
            h,
            size: bytes,
        })
    }

    fn progressive(kind: &str, w: i32, h: i32, sizes: Vec<i32>) -> e::PhotoSize {
        e::PhotoSize::Progressive(t::PhotoSizeProgressive {
            r#type: kind.into(),
            w,
            h,
            sizes,
        })
    }

    fn document(id: i64, thumbs: Vec<e::PhotoSize>) -> t::Document {
        t::Document {
            id,
            access_hash: 6,
            file_reference: b"d".to_vec(),
            date: 1,
            mime_type: "video/mp4".into(),
            size: 999,
            thumbs: Some(thumbs),
            video_thumbs: None,
            dc_id: 3,
            attributes: vec![],
        }
    }

    fn document_media(doc: t::Document, cover: Option<t::Photo>) -> e::MessageMedia {
        e::MessageMedia::Document(t::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: Some(e::Document::Document(doc)),
            alt_documents: None,
            video_cover: cover.map(|p| e::Photo::Photo(p)),
            video_timestamp: None,
            ttl_seconds: None,
        })
    }

    fn photo_media(p: t::Photo) -> e::MessageMedia {
        e::MessageMedia::Photo(t::MessageMediaPhoto {
            spoiler: false,
            live_photo: false,
            photo: Some(e::Photo::Photo(p)),
            ttl_seconds: None,
            video: None,
        })
    }

    #[test]
    fn largest_remote_size_inside_budget_wins_over_inline_and_oversized() {
        let p = photo(
            44,
            vec![
                e::PhotoSize::PhotoStrippedSize(t::PhotoStrippedSize {
                    r#type: "i".into(),
                    bytes: vec![1, 8, 8, 1],
                }),
                size("m", 320, 240, 20_000),
                progressive("y", 1280, 720, vec![1_000, 200_000, 400_000]),
                size("w", 1920, 1080, (LIMIT + 1) as i32),
            ],
        );
        let media = photo_media(p);
        let selected = selection::select(&media, "photo:44", 1).err();
        // Main photo size is the largest declared size (over budget), so
        // requesting that size is valid; the cover chooser then skips >LIMIT.
        assert!(selected.is_some());
        let main = selection::resolve(&media, None).unwrap();
        assert_eq!(main.size as usize, LIMIT + 1);
        let selected = selection::select(&media, "photo:44", main.size).unwrap();
        let Selected::Photo(photo) = selected else {
            panic!()
        };
        let chosen =
            photo::select(&photo.sizes, main.size as usize, photo::Request::default()).unwrap();
        assert_eq!(chosen.declared, 400_000);
        assert_eq!(chosen.thumb, "y");
    }

    #[test]
    fn video_cover_wins_ties_and_document_thumbs_are_used_otherwise() {
        let doc = document(
            70,
            vec![
                size("m", 320, 240, 100_000),
                progressive("x", 800, 600, vec![300_000]),
            ],
        );
        let cover = photo(
            71,
            vec![size("x", 640, 360, 300_000), size("y", 1280, 720, 300_000)],
        );
        let media = document_media(doc.clone(), Some(cover));
        let selected = selection::select(&media, "document:70", 999).unwrap();
        let chosen = choose(&media, &selected, false).unwrap();
        // Same size: video cover (priority 0) beats document thumb (priority 1).
        match &chosen.location {
            e::InputFileLocation::InputPhotoFileLocation(x) => {
                assert_eq!(x.id, 71);
                assert_eq!(x.thumb_size, "x");
            }
            _ => panic!("expected video cover"),
        }
        assert_eq!(chosen.bytes, 300_000);

        // Without a usable cover the largest document thumbnail wins.
        let no_cover = document_media(doc, None);
        let selected = selection::select(&no_cover, "document:70", 999).unwrap();
        let chosen = choose(&no_cover, &selected, false).unwrap();
        match &chosen.location {
            e::InputFileLocation::InputDocumentFileLocation(x) => {
                assert_eq!(x.id, 70);
                assert_eq!(x.thumb_size, "x");
            }
            _ => panic!("expected document thumb"),
        }
        assert_eq!(chosen.bytes, 300_000);
    }

    #[test]
    fn only_grid_video_prefers_a_sufficient_width_and_uses_its_own_dc() {
        let mut doc = document(
            70,
            vec![size("s", 90, 60, 400), size("x", 640, 360, 32_000)],
        );
        let cover = photo(
            71,
            vec![
                progressive("y", 1280, 720, vec![200_000]),
                size("w", 1920, 1080, LIMIT as i32 + 1),
            ],
        );
        let media = document_media(doc.clone(), Some(cover));
        let selected = selection::select(&media, "document:70", 999).unwrap();
        let grid = choose(&media, &selected, true).unwrap();
        let hd = choose(&media, &selected, false).unwrap();
        assert_eq!((grid.width, grid.bytes, grid.dc), (640, 32_000, 3));
        assert_eq!((hd.width, hd.bytes, hd.dc), (1280, 200_000, 2));
        doc.thumbs = Some(vec![size("m", 320, 240, 9_000), size("s", 90, 60, 10_000)]);
        for (mime, expected) in [("video/mp4", 320), ("image/jpeg", 90)] {
            doc.mime_type = mime.into();
            let media = document_media(doc.clone(), None);
            let selected = selection::select(&media, "document:70", 999).unwrap();
            assert_eq!(choose(&media, &selected, true).unwrap().width, expected);
        }
    }

    #[tokio::test]
    async fn prepared_source_checks_every_slot_and_never_refreshes_a_cover_as_a_body() {
        use grammers_client::tl::{Deserializable, Serializable};
        use grammers_session::{SessionData, storages::MemorySession};
        let session = std::sync::Arc::new(MemorySession::from(SessionData::default()));
        let sender = grammers_client::SenderPool::new(session.clone(), 1);
        let client = Client::new(sender.handle);
        let pool = FilePool::new(client.clone(), session, 1, None, 1).unwrap();
        let peer = PeerId::chat(7).unwrap().to_ambient_ref();
        let mut bytes = vec![0; 8];
        bytes.extend(1_i32.to_le_bytes());
        bytes.extend(e::Peer::Chat(t::PeerChat { chat_id: 7 }).to_bytes());
        bytes.extend([0; 8]);
        let mut raw = t::Message::from_bytes(&bytes).unwrap();
        raw.media = Some(document_media(
            document(70, vec![size("x", 640, 360, 300)]),
            None,
        ));
        let resolve = |raw: &t::Message, id, media, size| {
            source(
                &client,
                &pool,
                peer,
                id,
                media,
                size,
                photo::Request::default(),
                raw,
                true,
            )
        };
        let check = |raw: &t::Message| resolve(raw, 1, "document:70", 999);
        assert_eq!(
            resolve(&raw, 2, "document:70", 999).err(),
            Some("wrong_message")
        );
        assert_eq!(
            resolve(&raw, 1, "document:71", 999).err(),
            Some("media_changed")
        );
        assert_eq!(
            resolve(&raw, 1, "document:70", 998).err(),
            Some("media_changed")
        );
        let (src, plan) = check(&raw).unwrap();
        assert!(plan.is_none());
        assert_eq!(src.size, 300);
        assert_eq!(src.refresh(0).await, Err("file_reference"));
        raw.noforwards = true;
        assert!(check(&raw).is_ok());
        raw.noforwards = false;
        raw.ttl_period = Some(1);
        assert_eq!(check(&raw).err(), Some("content_protected"));
        raw.ttl_period = None;
        if let Some(e::MessageMedia::Document(d)) = &mut raw.media {
            d.ttl_seconds = Some(1);
        }
        assert_eq!(check(&raw).err(), Some("content_protected"));
        raw.peer_id = e::Peer::Chat(t::PeerChat { chat_id: 8 });
        assert_eq!(check(&raw).err(), Some("wrong_message"));
    }

    #[test]
    fn missing_or_oversized_candidates_fail_closed() {
        let empty = document_media(document(70, vec![]), None);
        let selected = selection::select(&empty, "document:70", 999).unwrap();
        assert_eq!(choose(&empty, &selected, false).err(), Some("no_cover"));

        let huge = document_media(
            document(70, vec![size("w", 2000, 2000, (LIMIT + 1) as i32)]),
            None,
        );
        let selected = selection::select(&huge, "document:70", 999).unwrap();
        assert_eq!(
            choose(&huge, &selected, false).err(),
            Some("cover_too_large")
        );
    }

    #[test]
    fn image_document_never_uses_empty_body_location() {
        for kind in ["", "m"] {
            let mut doc = document(70, vec![size(kind, 320, 240, 900)]);
            doc.mime_type = "image/jpeg".into();
            let media = document_media(doc, None);
            let selected = selection::select(&media, "document:70", 999).unwrap();
            let result = choose(&media, &selected, false);
            if kind.is_empty() {
                assert_eq!(result.unwrap_err(), "no_cover");
            } else {
                assert!(
                    matches!(result.unwrap().location,e::InputFileLocation::InputDocumentFileLocation(x) if x.thumb_size=="m")
                );
            }
        }
    }

    #[test]
    fn only_bounded_jpegs_are_returned() {
        assert!(valid(&[0xff, 0xd8, 0x00, 0xff, 0xd9]));
        assert!(valid(
            &[vec![0xff, 0xd8], vec![0u8; LIMIT - 4], vec![0xff, 0xd9]].concat()
        ));
        for bad in [
            &[][..],
            &[0xff, 0xd8][..],
            &[0xff, 0xd8, 0x00, 0x00][..],
            &[0x89, 0x50, 0x4e, 0x47][..],
            &[vec![0xff, 0xd8], vec![0u8; LIMIT - 3], vec![0xff, 0xd9]].concat(),
        ] {
            assert!(!valid(bad));
        }
        // Base64 of the raw cap leaves ample room under the 1 MiB IPC frame.
        let encoded = (LIMIT.div_ceil(3)) * 4;
        assert!(encoded + 128 < 1024 * 1024);
    }
}
