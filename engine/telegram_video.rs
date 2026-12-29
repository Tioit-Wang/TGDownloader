//! Resolve one document video version for streamed IPC reads. The message is
//! fetched once here, with the same read/retry policy as Source::from_peer,
//! and every protection, identity and variant check happens before a file
//! reader is created. Automatic reference refresh re-runs the same exact
//! version selection through telegram::resolve.
use super::{
    Reference, Source,
    metadata_rpc,
    selection::{self, Selected},
};
use crate::{Result, connections::FilePool, user::canonical};
use grammers_client::{
    Client,
    tl::{enums as e, types as t},
};
use grammers_session::types::PeerRef;

fn requested(media_id: &str, message_id: i32) -> Result<i64> {
    if message_id <= 0 {
        return Err("invalid_media");
    }
    let raw = media_id
        .strip_prefix("document:")
        .ok_or("invalid_media")?;
    let id = canonical(raw).map_err(|_| "invalid_media")?;
    if id <= 0 {
        return Err("invalid_media");
    }
    Ok(id)
}

pub async fn source<'a>(
    client: &'a Client,
    pool: &'a FilePool,
    peer: PeerRef,
    message_id: i32,
    media_id: &str,
    size: u64,
) -> Result<Source<'a>> {
    let _requested = requested(media_id, message_id)?;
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
    if message.id() != message_id || message.peer_id() != peer.id {
        return Err("wrong_message");
    }
    let e::Message::Message(raw) = &message.raw else {
        return Err("not_video");
    };
    if raw.noforwards || raw.ttl_period.is_some() {
        return Err("content_protected");
    }
    let raw_media = raw.media.as_ref().ok_or("not_video")?;
    let e::MessageMedia::Document(media) = raw_media else {
        return Err("not_video");
    };
    if media.ttl_seconds.is_some() {
        return Err("content_protected");
    }
    if media.round || media.voice {
        return Err("not_video");
    }
    let Selected::Document(document) = selection::select(raw_media, media_id, size)? else {
        return Err("not_video");
    };
    if !selection::playable_video(media, &document) {
        return Err("not_video");
    }
    let reference = Reference {
        location: e::InputFileLocation::InputDocumentFileLocation(
            t::InputDocumentFileLocation {
                id: document.id,
                access_hash: document.access_hash,
                file_reference: document.file_reference.clone(),
                thumb_size: String::new(),
            },
        ),
        dc: document.dc_id,
        revision: 0,
    };
    Ok(Source::build(
        client,
        pool,
        peer,
        message_id,
        (media_id.to_owned(), size, reference),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_positive_document_ids_are_accepted() {
        for bad in [
            "photo:1",
            "video:4",
            "document:0",
            "document:-1",
            "document:+1",
            "document:01",
            "document:not-a-number",
            "",
        ] {
            assert!(requested(bad, 1).is_err(), "{bad}");
        }
        assert!(requested("document:42", 0).is_err());
        assert_eq!(requested("document:42", 7), Ok(42));
    }
}
