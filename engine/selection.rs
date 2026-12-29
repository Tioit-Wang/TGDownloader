//! Versioned media selection shared by the message DTO, streaming, downloads
//! and cover lookup. Telegram may attach alternative documents (qualities) to
//! a message; every consumer must accept only the exact requested version, and
//! the server flag that disables alternatives must be honoured everywhere.
use crate::Result;
use grammers_client::{
    media::{Downloadable, Photo as ClientPhoto},
    tl::{enums as e, types as t},
};
use serde::Serialize;

pub const MAX_SIZE: u64 = 8u64 << 30;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Variant {
    pub media_id: String,
    pub size: u64,
    pub width: i32,
    pub height: i32,
    pub mime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
}

pub struct Resolved {
    pub identity: String,
    pub size: u64,
    pub location: e::InputFileLocation,
    pub dc: i32,
}

#[derive(Clone, Debug)]
pub enum Selected {
    Photo(t::Photo),
    Document(t::Document),
}

fn canonical_id(raw: &str) -> Option<i64> {
    raw.parse::<i64>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == raw)
}

pub fn parse_media(media_id: &str) -> Result<(&'static str, i64)> {
    let (kind, raw) = media_id.split_once(':').ok_or("invalid_media")?;
    let kind = match kind {
        "photo" => "photo",
        "document" => "document",
        _ => return Err("invalid_media"),
    };
    let id = canonical_id(raw).ok_or("invalid_media")?;
    Ok((kind, id))
}

pub fn check_request(media_id: &str, size: u64) -> Result<()> {
    parse_media(media_id)?;
    if size == 0 || size > MAX_SIZE {
        return Err("invalid_size");
    }
    Ok(())
}

/// Collapse internal Telegram media classes into the five public categories.
pub fn kind(kind: &str, mime: &str) -> &'static str {
    match kind {
        "photo" => "photo",
        "video" | "video_note" => "video",
        "audio" | "voice" => "audio",
        "animation" => "gif",
        "sticker" => "file",
        _ => {
            let mime = mime.split(';').next().unwrap_or(mime).trim();
            if mime.eq_ignore_ascii_case("image/gif") {
                "gif"
            } else if mime.starts_with("image/") {
                "photo"
            } else if mime.starts_with("video/") {
                "video"
            } else if mime.starts_with("audio/") {
                "audio"
            } else {
                "file"
            }
        }
    }
}

/// Original upstream classification for code paths (sending/forwarding) that
/// still speak in Telegram's own media class names.
pub fn unsupported(media: &e::MessageMedia) -> bool {
    match media {
        e::MessageMedia::Document(m) => match m.document.as_ref() {
            Some(e::Document::Document(doc)) => doc.attributes.iter().any(|attr| {
                matches!(
                    attr,
                    e::DocumentAttribute::Animated
                        | e::DocumentAttribute::Sticker(_)
                        | e::DocumentAttribute::CustomEmoji(_)
                )
            }),
            _ => false,
        },
        _ => false,
    }
}

fn document_meta(doc: &t::Document) -> (i32, i32, Option<String>) {
    let mut width = 0;
    let mut height = 0;
    let mut codec = None;
    for attr in &doc.attributes {
        match attr {
            e::DocumentAttribute::Video(v) => {
                width = v.w;
                height = v.h;
                codec = v.video_codec.clone().filter(|c| !c.trim().is_empty());
            }
            e::DocumentAttribute::ImageSize(x) if width == 0 && height == 0 => {
                width = x.w;
                height = x.h;
            }
            _ => {}
        }
    }
    (width, height, codec)
}

fn document_variant(doc: &t::Document) -> Option<Variant> {
    if doc.id <= 0 || doc.size <= 0 {
        return None;
    }
    let (width, height, codec) = document_meta(doc);
    Some(Variant {
        media_id: format!("document:{}", doc.id),
        size: doc.size as u64,
        width,
        height,
        mime: doc.mime_type.clone(),
        codec,
    })
}

fn photo_size(media: &t::MessageMediaPhoto) -> Option<u64> {
    ClientPhoto::from_raw_media(media.clone())
        .size()
        .map(|n| n as u64)
        .filter(|n| *n > 0)
}

fn photo_dimensions(photo: &t::Photo, size: u64) -> (i32, i32) {
    for entry in &photo.sizes {
        match entry {
            e::PhotoSize::Size(x) if x.size as u64 == size => return (x.w, x.h),
            e::PhotoSize::Progressive(x) if x.sizes.last().is_some_and(|n| *n as u64 == size) => {
                return (x.w, x.h);
            }
            e::PhotoSize::PhotoCachedSize(x) if x.bytes.len() as u64 == size => {
                return (x.w, x.h);
            }
            _ => {}
        }
    }
    (0, 0)
}

fn photo_variant(media: &t::MessageMediaPhoto) -> Option<Variant> {
    let e::Photo::Photo(photo) = media.photo.as_ref()? else {
        return None;
    };
    if photo.id <= 0 {
        return None;
    }
    let size = photo_size(media)?;
    let (width, height) = photo_dimensions(photo, size);
    Some(Variant {
        media_id: format!("photo:{}", photo.id),
        size,
        width,
        height,
        mime: "image/jpeg".into(),
        codec: None,
    })
}

/// Variants for a message media, main document/photo first. The server flag
/// disabling alternatives suppresses every non-main document.
pub fn variants(media: &e::MessageMedia) -> Vec<Variant> {
    match media {
        e::MessageMedia::Photo(photo) => photo_variant(photo).into_iter().collect(),
        e::MessageMedia::Document(m) => {
            let Some(e::Document::Document(main)) = m.document.as_ref() else {
                return vec![];
            };
            let Some(first) = document_variant(main) else {
                return vec![];
            };
            let mut list = vec![first];
            if !m.nopremium
                && let Some(alts) = &m.alt_documents
            {
                for item in alts {
                    let e::Document::Document(doc) = item else {
                        continue;
                    };
                    let Some(variant) = document_variant(doc) else {
                        continue;
                    };
                    if !list.iter().any(|x| x.media_id == variant.media_id) {
                        list.push(variant);
                    }
                }
            }
            list
        }
        _ => vec![],
    }
}

/// Accept only the exact requested version from the server's current message.
pub fn select(media: &e::MessageMedia, media_id: &str, size: u64) -> Result<Selected> {
    let (kind, id) = parse_media(media_id)?;
    if size == 0 || size > MAX_SIZE {
        return Err("invalid_size");
    }
    match (media, kind) {
        (e::MessageMedia::Photo(m), "photo") => {
            if m.ttl_seconds.is_some() {
                return Err("content_protected");
            }
            let e::Photo::Photo(photo) = m.photo.as_ref().ok_or("media_changed")? else {
                return Err("media_changed");
            };
            if photo.id != id || photo_size(m) != Some(size) {
                return Err("media_changed");
            }
            Ok(Selected::Photo(photo.clone()))
        }
        (e::MessageMedia::Document(m), "document") => {
            if m.ttl_seconds.is_some() {
                return Err("content_protected");
            }
            let e::Document::Document(main) = m.document.as_ref().ok_or("media_changed")? else {
                return Err("media_changed");
            };
            if main.id <= 0 || main.size <= 0 {
                return Err("media_changed");
            }
            if main.id == id && main.size as u64 == size {
                return Ok(Selected::Document(main.clone()));
            }
            if m.nopremium {
                return Err("media_changed");
            }
            m.alt_documents
                .as_ref()
                .into_iter()
                .flatten()
                .find_map(|item| match item {
                    e::Document::Document(doc)
                        if doc.id == id && doc.size > 0 && doc.size as u64 == size =>
                    {
                        Some(doc.clone())
                    }
                    _ => None,
                })
                .map(Selected::Document)
                .ok_or("media_changed")
        }
        _ => Err("media_changed"),
    }
}

impl Selected {
    pub fn resolved(&self) -> Result<Resolved> {
        match self {
            Selected::Photo(photo) => {
                if photo.id <= 0 {
                    return Err("invalid_media");
                }
                let media = ClientPhoto::from_raw(e::Photo::Photo(photo.clone()));
                let size = media.size().filter(|n| *n > 0).ok_or("unknown_size")? as u64;
                let location = media.to_raw_input_location().ok_or("no_location")?;
                Ok(Resolved {
                    identity: format!("photo:{}", photo.id),
                    size,
                    location,
                    dc: photo.dc_id,
                })
            }
            Selected::Document(doc) => {
                if doc.id <= 0 || doc.size <= 0 {
                    return Err("invalid_media");
                }
                let location = e::InputFileLocation::InputDocumentFileLocation(
                    t::InputDocumentFileLocation {
                        id: doc.id,
                        access_hash: doc.access_hash,
                        file_reference: doc.file_reference.clone(),
                        thumb_size: String::new(),
                    },
                );
                Ok(Resolved {
                    identity: format!("document:{}", doc.id),
                    size: doc.size as u64,
                    location,
                    dc: doc.dc_id,
                })
            }
        }
    }
}

fn main_media(media: &e::MessageMedia) -> Result<Selected> {
    match media {
        e::MessageMedia::Photo(m) => {
            if m.ttl_seconds.is_some() {
                return Err("content_protected");
            }
            let e::Photo::Photo(photo) = m.photo.as_ref().ok_or("unsupported_media")? else {
                return Err("unsupported_media");
            };
            Ok(Selected::Photo(photo.clone()))
        }
        e::MessageMedia::Document(m) => {
            if m.ttl_seconds.is_some() {
                return Err("content_protected");
            }
            let e::Document::Document(doc) = m.document.as_ref().ok_or("unsupported_media")? else {
                return Err("unsupported_media");
            };
            Ok(Selected::Document(doc.clone()))
        }
        _ => Err("unsupported_media"),
    }
}

/// Resolve the main media (want = None) or one exact requested variant.
pub fn resolve(media: &e::MessageMedia, want: Option<(&str, u64)>) -> Result<Resolved> {
    let selected = match want {
        Some((media_id, size)) => select(media, media_id, size)?,
        None => main_media(media)?,
    };
    selected.resolved()
}

/// The streaming preview accepts only non-round, non-voice, non-animated video
/// documents. It mirrors the previous mime check without trusting the
/// normalised DTO category, because video notes and animations share video/*.
pub fn playable_video(media: &t::MessageMediaDocument, doc: &t::Document) -> bool {
    if media.round || media.voice || !doc.mime_type.starts_with("video/") {
        return false;
    }
    for attr in &doc.attributes {
        match attr {
            e::DocumentAttribute::Video(v) if v.round_message => return false,
            e::DocumentAttribute::Animated
            | e::DocumentAttribute::Sticker(_)
            | e::DocumentAttribute::CustomEmoji(_) => return false,
            _ => {}
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_client::tl::types as t;

    fn video_attr(w: i32, h: i32, codec: Option<&str>, round: bool) -> e::DocumentAttribute {
        e::DocumentAttribute::Video(t::DocumentAttributeVideo {
            round_message: round,
            supports_streaming: true,
            nosound: false,
            duration: 12.0,
            w,
            h,
            preload_prefix_size: None,
            video_start_ts: None,
            video_codec: codec.map(str::to_owned),
        })
    }

    fn doc(id: i64, size: i64, mime: &str, attrs: Vec<e::DocumentAttribute>) -> t::Document {
        t::Document {
            id,
            access_hash: 7,
            file_reference: b"ref".to_vec(),
            date: 1_700_000_000,
            mime_type: mime.into(),
            size,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes: attrs,
        }
    }

    fn media(
        main: t::Document,
        alts: Vec<t::Document>,
        nopremium: bool,
        ttl: Option<i32>,
    ) -> e::MessageMedia {
        e::MessageMedia::Document(t::MessageMediaDocument {
            nopremium,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: Some(e::Document::Document(main)),
            alt_documents: (!alts.is_empty()).then(|| {
                alts.into_iter().map(e::Document::Document).collect()
            }),
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: ttl,
        })
    }

    fn photo_media(sizes: Vec<e::PhotoSize>, ttl: Option<i32>) -> e::MessageMedia {
        e::MessageMedia::Photo(t::MessageMediaPhoto {
            spoiler: false,
            live_photo: false,
            photo: Some(e::Photo::Photo(t::Photo {
                has_stickers: false,
                id: 44,
                access_hash: 9,
                file_reference: b"p".to_vec(),
                date: 1_700_000_001,
                sizes,
                video_sizes: None,
                dc_id: 1,
            })),
            ttl_seconds: ttl,
            video: None,
        })
    }

    #[test]
    fn variants_keep_main_first_and_honour_disable_flag() {
        let main = doc(10, 900, "video/mp4", vec![video_attr(1920, 1080, Some("h264"), false)]);
        let alt = doc(11, 500, "video/mp4", vec![video_attr(1280, 720, Some("h264"), false)]);
        let dup = doc(10, 900, "video/mp4", vec![]);
        let bad = doc(0, 0, "video/mp4", vec![]);
        let list = variants(&media(main.clone(), vec![alt.clone(), dup, bad], false, None));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].media_id, "document:10");
        assert_eq!(list[0].size, 900);
        assert_eq!((list[0].width, list[0].height), (1920, 1080));
        assert_eq!(list[0].codec.as_deref(), Some("h264"));
        assert_eq!(list[0].mime, "video/mp4");
        assert_eq!(list[1].media_id, "document:11");
        assert_eq!((list[1].width, list[1].height), (1280, 720));

        // Server disables alternatives: never advertise them.
        let disabled = variants(&media(main, vec![alt], true, None));
        assert_eq!(disabled.len(), 1);
        assert_eq!(disabled[0].media_id, "document:10");
        let json = serde_json::to_value(&disabled[0]).unwrap();
        assert_eq!(json["media_id"], "document:10");
        assert!(json.get("codec").is_some());
        let no_codec = variants(&media(
            doc(12, 10, "application/pdf", vec![]),
            vec![],
            false,
            None,
        ));
        let json = serde_json::to_value(&no_codec[0]).unwrap();
        assert!(json.get("codec").is_none());
        assert_eq!(json["width"], 0);
        assert_eq!(json["height"], 0);
        assert_eq!(json["mime"], "application/pdf");
    }

    #[test]
    fn photo_variant_matches_dto_size_and_dimensions() {
        let sizes = vec![
            e::PhotoSize::PhotoStrippedSize(t::PhotoStrippedSize {
                r#type: "i".into(),
                bytes: vec![1, 8, 8, 1],
            }),
            e::PhotoSize::Size(t::PhotoSize {
                r#type: "m".into(),
                w: 320,
                h: 240,
                size: 50,
            }),
            e::PhotoSize::Size(t::PhotoSize {
                r#type: "x".into(),
                w: 800,
                h: 600,
                size: 900,
            }),
        ];
        let list = variants(&photo_media(sizes, None));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].media_id, "photo:44");
        assert_eq!(list[0].size, 900);
        assert_eq!((list[0].width, list[0].height), (800, 600));
        assert_eq!(list[0].mime, "image/jpeg");
        assert!(variants(&e::MessageMedia::Empty).is_empty());
    }

    #[test]
    fn public_categories_cover_every_mime_family() {
        for (raw, mime, want) in [
            ("photo", "image/jpeg", "photo"),
            ("video", "video/mp4", "video"),
            ("video_note", "video/mp4", "video"),
            ("audio", "audio/ogg", "audio"),
            ("voice", "audio/ogg", "audio"),
            ("animation", "video/mp4", "gif"),
            ("sticker", "image/webp", "file"),
            ("document", "video/mp4", "video"),
            ("document", "video/x-matroska", "video"),
            ("document", "image/png", "photo"),
            ("document", "image/gif", "gif"),
            ("document", "audio/mpeg", "audio"),
            ("document", "application/pdf", "file"),
            ("document", "application/octet-stream", "file"),
        ] {
            assert_eq!(kind(raw, mime), want, "{raw} {mime}");
        }
    }

    #[test]
    fn select_requires_exact_current_variant_and_respects_flag_and_ttl() {
        let main = doc(10, 900, "video/mp4", vec![video_attr(1920, 1080, None, false)]);
        let alt = doc(11, 500, "video/mp4", vec![video_attr(1280, 720, None, false)]);
        let allowed = media(main.clone(), vec![alt.clone()], false, None);
        assert_eq!(
            select(&allowed, "document:11", 500).unwrap().resolved().unwrap().identity,
            "document:11"
        );
        assert_eq!(
            select(&allowed, "document:10", 900).unwrap().resolved().unwrap().dc,
            2
        );
        for (id, size) in [
            ("document:11", 501),
            ("document:12", 500),
            ("document:010", 900),
            ("photo:10", 900),
            ("document:0", 1),
        ] {
            assert!(select(&allowed, id, size).is_err(), "{id} {size}");
        }
        let disabled = media(main.clone(), vec![alt.clone()], true, None);
        assert_eq!(
            select(&disabled, "document:11", 500).err(),
            Some("media_changed")
        );
        assert!(select(&disabled, "document:10", 900).is_ok());
        let ttl = media(main, vec![alt], false, Some(30));
        assert_eq!(select(&ttl, "document:10", 900).err(), Some("content_protected"));
        assert_eq!(resolve(&ttl, None).err(), Some("content_protected"));
        assert!(check_request("document:10", 900).is_ok());
        for bad in ["document:0", "video:1", "document:01", "photo:-1", ""] {
            assert_eq!(check_request(bad, 1).err(), Some("invalid_media"), "{bad}");
        }
        assert_eq!(check_request("photo:1", 0).err(), Some("invalid_size"));
        assert_eq!(check_request("photo:1", MAX_SIZE + 1).err(), Some("invalid_size"));
    }

    #[test]
    fn resolve_selects_main_or_requested_photo_and_checks_ttl() {
        let media = photo_media(
            vec![e::PhotoSize::Size(t::PhotoSize {
                r#type: "w".into(),
                w: 1280,
                h: 720,
                size: 700,
            })],
            None,
        );
        let main = resolve(&media, None).unwrap();
        let wanted = resolve(&media, Some(("photo:44", 700))).unwrap();
        assert_eq!(main.identity, wanted.identity);
        assert_eq!((main.size, main.dc), (700, 1));
        assert!(resolve(&media, Some(("photo:44", 699))).is_err());
        assert!(resolve(&media, Some(("photo:45", 700))).is_err());
        assert_eq!(
            resolve(&photo_media(vec![], Some(5)), None).err(),
            Some("content_protected")
        );
        assert_eq!(
            resolve(&e::MessageMedia::Empty, None).err(),
            Some("unsupported_media")
        );
    }

    #[test]
    fn streaming_accepts_plain_video_only() {
        let mut media = t::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: None,
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        };
        assert!(playable_video(&media, &doc(1, 10, "video/mp4", vec![])));
        assert!(playable_video(
            &media,
            &doc(1, 10, "video/x-matroska", vec![video_attr(1, 1, None, false)])
        ));
        assert!(!playable_video(&media, &doc(1, 10, "image/png", vec![])));
        assert!(!playable_video(
            &media,
            &doc(1, 10, "video/mp4", vec![video_attr(1, 1, None, true)])
        ));
        assert!(!playable_video(
            &media,
            &doc(1, 10, "video/mp4", vec![e::DocumentAttribute::Animated])
        ));
        assert!(!playable_video(
            &media,
            &doc(
                1,
                10,
                "video/mp4",
                vec![e::DocumentAttribute::Sticker(t::DocumentAttributeSticker {
                    mask: false,
                    alt: "x".into(),
                    stickerset: e::InputStickerSet::Empty,
                    mask_coords: None,
                })]
            )
        ));
        media.round = true;
        assert!(!playable_video(&media, &doc(1, 10, "video/mp4", vec![])));
        media.round = false;
        media.voice = true;
        assert!(!playable_video(&media, &doc(1, 10, "video/mp4", vec![])));
    }
}
