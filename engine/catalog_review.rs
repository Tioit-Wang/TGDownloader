//! Read-only historical probes. Absence in a response is not a deletion receipt.
use super::{Account, Message};
use crate::Result;
use grammers_client::tl::enums as e;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn check_ids(ids: &[i32]) -> Result<()> {
    if !(1..=16).contains(&ids.len())
        || ids.iter().any(|&id| id <= 0)
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
    {
        return Err("invalid_message_ids");
    }
    Ok(())
}

fn finding(id: i32, empty: Option<bool>, message: Option<Value>) -> Value {
    match (empty, message) {
        (Some(true), None) => json!({"id":id,"state":"deleted"}),
        (Some(false), Some(m)) => json!({"id":id,"state":"present","message":m}),
        _ => json!({"id":id,"state":"unknown"}),
    }
}

impl Account<'_> {
    pub async fn catalog_review(&self, peer: &str, ids: &[i32]) -> Result<Value> {
        check_ids(ids)?;
        let d = self.resolve(peer).await?;
        if d.chat.id != peer
            || d.chat.protected
            || !matches!(d.chat.kind, "channel" | "supergroup" | "group")
        {
            return Err("content_protected");
        }
        let values = self
            .read(|| self.client.get_messages_by_id(d.reference, ids))
            .await?;
        if values.len() != ids.len() {
            return Err("wrong_message");
        }
        let mut rows = Vec::with_capacity(ids.len());
        for (&id, value) in ids.iter().zip(values) {
            let Some(m) = value else {
                rows.push(finding(id, None, None));
                continue;
            };
            if m.id() != id || m.peer_id() != d.reference.id {
                return Err("wrong_message");
            }
            let empty = matches!(&m.raw, e::Message::Empty(_));
            let message =
                Message::from_raw(&m.raw, &d.chat, self.id, &HashMap::new())?.map(|v| json!(v));
            rows.push(finding(id, Some(empty), message));
        }
        Ok(json!({"peer":peer,"rows":rows}))
    }
}

#[test]
fn explicit_empty_is_distinct_from_missing_response() {
    assert!(check_ids(&[]).is_err());
    assert!(check_ids(&[4, 4]).is_err());
    assert!(check_ids(&[-1]).is_err());
    assert!(check_ids(&(1..=16).collect::<Vec<_>>()).is_ok());
    assert!(check_ids(&(1..=17).collect::<Vec<_>>()).is_err());
    assert_eq!(finding(7, None, None)["state"], "unknown");
    assert_eq!(finding(7, Some(false), None)["state"], "unknown");
    assert_eq!(
        finding(7, Some(true), None),
        json!({"id":7,"state":"deleted"})
    );
    assert_eq!(
        finding(7, Some(false), Some(json!({"id":7})))["state"],
        "present"
    );
}
