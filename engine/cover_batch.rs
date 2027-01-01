//! Short-lived capabilities scoped to one resident account. No raw message,
//! access hash, location or file reference crosses the IPC boundary.
use super::{Account, canonical, control_error};
use crate::Result;
use grammers_client::tl::{Deserializable, Serializable, enums as e, types as t};
use grammers_session::types::{PeerId, PeerRef};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};
use tokio::time::Instant;

const TTL: Duration = Duration::from_secs(60);
const BATCHES: usize = 8;
const MAX_IDS: usize = 32;
// Store only bounded TL bytes (at most 32 MiB total), not the client's peer
// map or a graph of variable-capacity vectors. Oversize slots fail separately.
const SLOT_BYTES: usize = 128 * 1024;

fn validate(ids: &[i32]) -> Result<()> {
    if !(1..=MAX_IDS).contains(&ids.len())
        || ids
            .iter()
            .enumerate()
            .any(|(i, &id)| id <= 0 || ids[..i].contains(&id))
    {
        return Err("invalid_message_ids");
    }
    Ok(())
}

struct Batch {
    id: u64,
    peer: PeerRef,
    expires: Instant,
    slots: HashMap<i32, Result<Box<[u8]>>>,
}

#[derive(Default)]
pub(super) struct Batches(VecDeque<Batch>);

impl Batches {
    fn expire(&mut self) {
        let now = Instant::now();
        self.0.retain(|b| now < b.expires);
    }

    fn insert(
        &mut self,
        id: u64,
        peer: PeerRef,
        ids: &[i32],
        messages: impl Iterator<Item = Option<e::Message>>,
    ) -> Value {
        self.expire();
        let slots = ids
            .iter()
            .copied()
            .zip(messages)
            .map(|(id, message)| {
                let slot = match message {
                    Some(e::Message::Message(raw))
                        if raw.id != id || PeerId::from(raw.peer_id.clone()) != peer.id =>
                    {
                        Err("wrong_message")
                    }
                    Some(e::Message::Message(raw)) => {
                        let bytes = raw.to_bytes();
                        if bytes.len() > SLOT_BYTES {
                            Err("no_cover")
                        } else {
                            Ok(bytes.into_boxed_slice())
                        }
                    }
                    _ => Err("no_message"),
                };
                (id, slot)
            })
            .collect();
        if self.0.len() == BATCHES {
            self.0.pop_front();
        }
        self.0.push_back(Batch {
            id,
            peer,
            expires: Instant::now() + TTL,
            slots,
        });
        json!({"batch": id, "count": ids.len()})
    }

    fn get(&mut self, id: u64, peer: i64, message_id: i32) -> Result<(PeerRef, t::Message)> {
        self.expire();
        let batch = self
            .0
            .iter()
            .find(|b| b.id == id)
            .ok_or("cover_batch_expired")?;
        if batch.peer.id.bot_api_dialog_id() != Some(peer) {
            return Err("wrong_peer");
        }
        let bytes = batch
            .slots
            .get(&message_id)
            .ok_or("no_message")?
            .as_deref()
            .map_err(|&e| e)?;
        let raw = t::Message::from_bytes(bytes).map_err(|_| "wrong_message")?;
        Ok((batch.peer, raw))
    }
}

impl Account<'_> {
    /// A cached access hash is only an address. Require fresh dialog membership
    /// AND the matching full chat before reporting membership. If we have no
    /// address yet, ask the host to use its existing paginated verification.
    pub async fn cover_dialog(&self, peer: &str) -> Result<Value> {
        use grammers_session::Session;
        let id = PeerId::from_bot_api_dialog_id(canonical(peer)?).ok_or("invalid_peer")?;
        let reference = match self.cached(id) {
            Some(d) => Some(d.reference),
            None => self.session.peer_ref(id).await.map_err(|_| "session")?,
        };
        let Some(reference) = reference else { return Ok(Value::Null); };
        let request = grammers_client::tl::functions::messages::GetPeerDialogs {
            peers: vec![t::InputDialogPeer { peer: reference.into() }.into()],
        };
        let e::messages::PeerDialogs::Dialogs(data) = self.pool.control_rpc(|| self.client.invoke(&request)).await.map_err(control_error)?;
        if !matches!(data.dialogs.as_slice(), [e::Dialog::Dialog(d)] if PeerId::from(d.peer.clone()) == id) {
            return Ok(Value::Null);
        }
        let mut matching = data.chats.into_iter().filter(|c| match c {
            e::Chat::Chat(v) => PeerId::chat(v.id) == Some(id),
            e::Chat::Channel(v) => PeerId::channel(v.id) == Some(id),
            _ => false,
        });
        let Some(raw) = matching.next() else { return Ok(Value::Null); };
        if matching.next().is_some() { return Err("wrong_peer"); }
        if matches!(&raw,e::Chat::Chat(c) if c.left || c.deactivated || c.migrated_to.is_some())
            || matches!(&raw,e::Chat::Channel(c) if c.left || c.min) {
            return Err("peer_not_resolved");
        }
        let dialog = Self::dialog(&grammers_client::peer::Peer::from_raw(self.client, raw)).await?;
        if dialog.reference.id != id || dialog.chat.id != peer { return Err("wrong_peer"); }
        let chat = self.retain(dialog).chat;
        Ok(json!({"id":chat.id, "kind":chat.kind, "protected":chat.protected}))
    }

    pub fn expire_cover_batches(&self) {
        self.covers.borrow_mut().expire();
    }

    pub async fn cover_batch(&self, id: u64, peer: &str, ids: &[i32]) -> Result<Value> {
        validate(ids)?;
        let signed = canonical(peer).map_err(|_| "invalid_peer")?;
        let d = self.resolve(peer).await?;
        if d.chat.id != peer || d.reference.id.bot_api_dialog_id() != Some(signed) {
            return Err("wrong_peer");
        }
        // One paced call. A failed preparation is retried as a batch by the
        // owner, never via per-message lookups or a partial stale fallback.
        let messages = self
            .pool
            .control_rpc(|| self.client.get_messages_by_id(d.reference, ids))
            .await
            .map_err(control_error)?;
        Ok(self.covers.borrow_mut().insert(
            id,
            d.reference,
            ids,
            messages.into_iter().map(|m| m.map(|m| m.raw)),
        ))
    }

    pub fn cover_message(
        &self,
        id: u64,
        peer: i64,
        message_id: i32,
    ) -> Result<(PeerRef, t::Message)> {
        self.pool.check_session()?;
        let (reference, raw) = self.covers.borrow_mut().get(id, peer, message_id)?;
        // Never trigger another resolve. Reject changes already observed by
        // the account while this batch was in flight.
        if let Some(d) = self.cached(reference.id) {
            if d.reference != reference {
                return Err("cover_batch_expired");
            }
        }
        Ok((reference, raw))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(chat_id: i64, id: i32) -> t::Message {
        let mut bytes = vec![0; 8];
        bytes.extend(id.to_le_bytes());
        bytes.extend(e::Peer::Chat(t::PeerChat { chat_id }).to_bytes());
        bytes.extend([0; 8]);
        t::Message::from_bytes(&bytes).unwrap()
    }

    #[test]
    fn only_positive_unique_bounded_ids_are_admitted() {
        for ids in [vec![], vec![0], vec![-1], vec![4, 1, 4], (1..=33).collect()] {
            assert_eq!(validate(&ids), Err("invalid_message_ids"));
        }
        assert_eq!(validate(&[i32::MAX]), Ok(()));
        assert_eq!(validate(&(1..=32).rev().collect::<Vec<_>>()), Ok(()));
    }

    #[test]
    fn batch_isolates_invalid_slots_and_never_exposes_raw_messages() {
        let mut store = Batches::default();
        let peer = PeerId::chat(7).unwrap().to_ambient_ref();
        let mut first = raw(7, 1);
        first.message = "private fixture".into();
        let mut oversized = raw(7, 5);
        oversized.message = "01234567".repeat(SLOT_BYTES / 8);
        let mut protected = raw(7, 6);
        protected.noforwards = true;
        let rows = [
            Some(first.clone()),
            None,
            Some(raw(7, 9)),
            Some(raw(8, 4)),
            Some(oversized),
            Some(protected),
        ];
        let reply = store.insert(
            10,
            peer,
            &[1, 2, 3, 4, 5, 6, 7],
            rows.into_iter().map(|m| m.map(Into::into)),
        );
        assert_eq!(reply, json!({"batch":10,"count":7}));
        for id in [2, 7, 8] {
            assert_eq!(store.get(10, -7, id).err(), Some("no_message"));
        }
        for id in [3, 4] {
            assert_eq!(store.get(10, -7, id).err(), Some("wrong_message"));
        }
        assert_eq!(store.get(10, -7, 5).err(), Some("no_cover"));
        assert!(store.get(10, -7, 6).unwrap().1.noforwards);
        assert_eq!(store.get(10, -8, 1).err(), Some("wrong_peer"));
        assert_eq!(store.get(11, -7, 1).err(), Some("cover_batch_expired"));
        store.insert(11, peer, &[1], [Some(raw(7, 1).into())].into_iter());
        assert_eq!(store.get(10, -7, 1).unwrap().1, first);
        assert_eq!(store.get(11, -7, 1).unwrap().1.message, "");
    }

    #[tokio::test(start_paused = true)]
    async fn bounded_fifo_with_non_sliding_expiration() {
        let mut store = Batches::default();
        let peer = PeerId::chat(7).unwrap().to_ambient_ref();
        for id in 1..=BATCHES as u64 + 1 {
            store.insert(id, peer, &[1], [Some(raw(7, 1).into())].into_iter());
        }
        assert_eq!(store.0.len(), BATCHES);
        assert_eq!(store.get(1, -7, 1).err(), Some("cover_batch_expired"));
        tokio::time::advance(TTL - Duration::from_millis(1)).await;
        assert!(store.get(2, -7, 1).is_ok());
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(store.get(2, -7, 1).err(), Some("cover_batch_expired"));
        assert!(store.0.is_empty());
    }
}
