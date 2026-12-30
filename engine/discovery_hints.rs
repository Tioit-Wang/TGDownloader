//! Lossy wake-ups only. History remains authoritative, including after gaps.
use grammers_client::tl::enums::{Message, Peer, Update, Updates};
use grammers_session::{types::PeerId, updates::UpdatesLike};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
};
use tokio::{sync::mpsc::Receiver, task::JoinHandle};

const LIMIT: usize = 512;
type Pending = Mutex<BTreeSet<i64>>;

pub(super) struct Hints {
    pending: Arc<Pending>,
    worker: JoinHandle<()>,
}

impl Hints {
    pub(super) fn start(mut updates: Receiver<UpdatesLike>) -> Self {
        let pending = Arc::new(Pending::default());
        let sink = pending.clone();
        let worker = tokio::spawn(async move {
            while let Some(frame) = updates.recv().await {
                match frame {
                    UpdatesLike::Updates(Updates::Updates(u)) => batch(&sink, u.updates).await,
                    UpdatesLike::Updates(Updates::Combined(u)) => batch(&sink, u.updates).await,
                    UpdatesLike::Updates(Updates::UpdateShort(u)) => record(&sink, &u.update),
                    UpdatesLike::Updates(Updates::UpdateShortChatMessage(u)) => {
                        insert(&sink, PeerId::chat(u.chat_id.max(0)));
                    }
                    _ => {}
                }
                tokio::task::yield_now().await;
            }
        });
        Self { pending, worker }
    }

    pub(super) fn take(&self) -> Value {
        let ids = std::mem::take(&mut *self.pending.lock().unwrap());
        Value::Array(
            ids.into_iter()
                .map(|id| Value::String(id.to_string()))
                .collect(),
        )
    }
}

impl Drop for Hints {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

async fn batch(sink: &Pending, updates: Vec<Update>) {
    for (i, update) in updates.into_iter().enumerate() {
        record(sink, &update);
        if i % 64 == 63 {
            tokio::task::yield_now().await;
        }
    }
}

fn record(sink: &Pending, update: &Update) {
    let message = match update {
        Update::NewMessage(u) => &u.message,
        Update::EditMessage(u) => &u.message,
        Update::NewChannelMessage(u) => &u.message,
        Update::EditChannelMessage(u) => &u.message,
        _ => return,
    };
    let Message::Message(m) = message else { return };
    // Pinned PeerId constructors evaluate their arithmetic even on invalid IDs.
    match &m.peer_id {
        Peer::Chat(c) if c.chat_id > 0 => insert(sink, PeerId::chat(c.chat_id)),
        Peer::Channel(c) if (1..=3_000_000_000_000).contains(&c.channel_id) => {
            insert(sink, PeerId::channel(c.channel_id));
        }
        _ => {}
    }
}

fn insert(sink: &Pending, peer: Option<PeerId>) {
    if let Some(id) = peer.and_then(PeerId::bot_api_dialog_id) {
        let mut ids = sink.lock().unwrap();
        if ids.len() < LIMIT {
            ids.insert(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{Activity, Command, wire};
    use grammers_client::tl::{Deserializable, Serializable, types as t};
    use serde_json::json;
    use tokio::sync::mpsc;

    fn message(peer: Peer) -> Message {
        let mut bytes = vec![0; 8];
        bytes.extend(1_i32.to_le_bytes());
        bytes.extend(peer.to_bytes());
        bytes.extend([0; 8]);
        t::Message::from_bytes(&bytes).unwrap().into()
    }

    fn short(id: i64) -> Updates {
        let mut raw = t::UpdateShortChatMessage::from_bytes(&[0; 40]).unwrap();
        raw.chat_id = id;
        raw.into()
    }

    async fn collect(frames: Vec<Updates>) -> Value {
        let (tx, rx) = mpsc::channel(2);
        let mut hints = Hints::start(rx);
        for frame in frames {
            tx.send(UpdatesLike::Updates(frame)).await.unwrap();
        }
        tx.send(UpdatesLike::ConnectionClosed).await.unwrap();
        tx.send(UpdatesLike::MalformedUpdates).await.unwrap();
        drop(tx);
        (&mut hints.worker).await.unwrap();
        let result = hints.take();
        assert!(hints.take() == json!([]));
        result
    }

    #[tokio::test]
    async fn new_edits_short_and_combined() {
        let chat = |chat_id| message(t::PeerChat { chat_id }.into());
        let channel = |channel_id| message(t::PeerChannel { channel_id }.into());
        let full = t::Updates {
            updates: vec![
                t::UpdateNewMessage {
                    message: chat(7),
                    pts: 1,
                    pts_count: 1,
                }
                .into(),
                t::UpdateEditMessage {
                    message: chat(9),
                    pts: 2,
                    pts_count: 1,
                }
                .into(),
            ],
            users: vec![],
            chats: vec![],
            date: 1,
            seq: 1,
        };
        let combined = t::UpdatesCombined {
            updates: vec![
                t::UpdateNewChannelMessage {
                    message: channel(8),
                    pts: 1,
                    pts_count: 1,
                }
                .into(),
            ],
            users: vec![],
            chats: vec![],
            date: 1,
            seq_start: 2,
            seq: 2,
        };
        let edit = t::UpdateShort {
            update: t::UpdateEditChannelMessage {
                message: channel(10),
                pts: 2,
                pts_count: 1,
            }
            .into(),
            date: 1,
        };
        let result = collect(vec![
            full.into(),
            combined.into(),
            edit.into(),
            short(11),
            short(7),
        ])
        .await;
        assert!(result == json!(["-1000000000010", "-1000000000008", "-11", "-9", "-7"]));
    }

    #[tokio::test]
    async fn no_private_unrelated_or_invalid_peers() {
        let mut frames = vec![
            short(i64::MIN),
            short(0),
            short(1_000_000_000_000),
            t::UpdateShort {
                update: Update::LoginToken,
                date: 1,
            }
            .into(),
        ];
        for peer in [
            t::PeerUser { user_id: 1 }.into(),
            t::PeerChannel {
                channel_id: i64::MAX,
            }
            .into(),
            t::PeerChat { chat_id: i64::MIN }.into(),
        ] {
            frames.push(
                t::UpdateShort {
                    update: t::UpdateNewMessage {
                        message: message(peer),
                        pts: 1,
                        pts_count: 1,
                    }
                    .into(),
                    date: 1,
                }
                .into(),
            );
        }
        assert!(collect(frames).await == json!([]));
    }

    #[tokio::test]
    async fn bounded_unique_and_reset() {
        let result = collect((1..=600).flat_map(|id| [short(id), short(id)]).collect()).await;
        let ids = result.as_array().unwrap();
        assert_eq!(ids.len(), 512);
        assert!(
            ids.iter()
                .rev()
                .zip(1..=512)
                .all(|(v, i)| v == &format!("-{i}"))
        );
    }

    #[tokio::test]
    async fn stop_with_live_sender() {
        let (tx, rx) = mpsc::channel(1);
        let hints = Hints::start(rx);
        tx.try_send(UpdatesLike::Updates(short(1))).unwrap();
        drop(hints);
        tokio::time::timeout(std::time::Duration::from_secs(1), tx.closed())
            .await
            .unwrap();
    }

    #[test]
    fn inline_control_only() {
        assert!(wire::CAPS.contains(&"discovery_hints_v1"));
        let cmd: Command = serde_json::from_value(json!({"op":"discovery_hints"})).unwrap();
        assert!(matches!(cmd, Command::DiscoveryHints));
        assert!(Activity::default().admit(1, &cmd).is_none());
        for bad in [
            json!({"op":"read","args":{"method":"discovery_hints"}}),
            json!({"op":"discovery_hints","args":{}}),
        ] {
            assert!(serde_json::from_value::<Command>(bad).is_err());
        }
    }
}
