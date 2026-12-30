//! Whole-dialog search indexes estimate messages, never exact catalog resources.
use super::{Account, PeerId, canonical, control_error};
use crate::Result;
use grammers_client::tl::{
    enums::{MessagesFilter, messages::SearchCounter},
    functions::messages::GetSearchCounters,
};
use serde_json::{Value, json};

fn group_id(key: &str) -> Result<PeerId> {
    let id = canonical(key)?;
    if id >= 0 {
        return Err("invalid_peer");
    }
    PeerId::from_bot_api_dialog_id(id).ok_or("invalid_peer")
}

fn allowed(key: &str, id: &str, kind: &str, protected: bool) -> bool {
    key == id && !protected && matches!(kind, "group" | "supergroup" | "channel")
}

// Never add the individual photo/video or voice/round-video buckets again.
fn filters() -> Vec<MessagesFilter> {
    use MessagesFilter::*;
    vec![
        InputMessagesFilterPhotoVideo,
        InputMessagesFilterDocument,
        InputMessagesFilterMusic,
        InputMessagesFilterRoundVoice,
        InputMessagesFilterGif,
    ]
}

fn estimate(rows: Vec<SearchCounter>) -> Option<i32> {
    let mut pending = filters();
    if rows.len() != pending.len() {
        return None;
    }
    let mut sum = 0_i32;
    for SearchCounter::Counter(row) in rows {
        let index = pending.iter().position(|filter| *filter == row.filter)?;
        pending.swap_remove(index);
        if row.count < 0 {
            return None;
        }
        // Even without the server's `inexact` flag this is only an estimate.
        sum = sum.checked_add(row.count)?;
    }
    Some(sum)
}

fn response(key: &str, rows: Vec<SearchCounter>) -> Value {
    json!({"peer": key, "estimate": estimate(rows)})
}

impl Account<'_> {
    pub async fn catalog_counts(&self, key: &str) -> Result<Value> {
        let expected = group_id(key)?;
        let d = self.resolve(key).await?;
        if d.reference.id != expected || !allowed(key, &d.chat.id, d.chat.kind, d.chat.protected) {
            return Err("content_protected");
        }
        let request = GetSearchCounters {
            peer: d.reference.into(),
            saved_peer_id: None,
            top_msg_id: None,
            filters: filters(),
        };
        // Use the shared control gate, but not the retrying metadata wrapper.
        let rows = self
            .pool
            .control_rpc(|| self.client.invoke(&request))
            .await
            .map_err(control_error)?;
        Ok(response(key, rows))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_client::tl::types::messages::SearchCounter as Row;

    fn rows(counts: [i32; 5]) -> Vec<SearchCounter> {
        use MessagesFilter::*;
        [
            InputMessagesFilterGif,
            InputMessagesFilterRoundVoice,
            InputMessagesFilterMusic,
            InputMessagesFilterDocument,
            InputMessagesFilterPhotoVideo,
        ]
        .into_iter()
        .zip(counts)
        .map(|(filter, count)| {
            SearchCounter::Counter(Row {
                filter,
                count,
                inexact: false,
            })
        })
        .collect()
    }

    #[test]
    fn only_canonical_negative_dialogs() {
        for key in [
            "",
            "me",
            "@group",
            "7",
            "+7",
            "-07",
            "-0",
            " -7",
            "-7 ",
            "-1000000000000",
            "-9223372036854775809",
        ] {
            assert!(group_id(key).is_err());
        }
        assert!(group_id("-7").is_ok());
        assert!(group_id("-1000000000007").is_ok());
    }

    #[test]
    fn same_unprotected_group_only() {
        for kind in ["group", "supergroup", "channel"] {
            assert!(allowed("-7", "-7", kind, false));
            assert!(!allowed("-7", "-7", kind, true));
            assert!(!allowed("-7", "-8", kind, false));
        }
        assert!(!allowed("-7", "-7", "private", false));
    }

    #[test]
    fn unordered_inexact_and_exact_are_both_estimates() {
        let mut values = rows([5, 10, 15, 70, 100]);
        let expected = json!({"peer":"-7","estimate":200});
        assert_eq!(response("-7", values.clone()), expected);
        let SearchCounter::Counter(first) = &mut values[0];
        first.inexact = true;
        assert_eq!(response("-7", values), expected);
    }

    #[test]
    fn no_partial_or_overlapping_totals() {
        let unknown = json!({"peer":"-7","estimate":null});
        let mut values = rows([1; 5]);
        assert_eq!(response("-7", vec![]), unknown);
        values.pop();
        assert_eq!(response("-7", values.clone()), unknown);
        values.push(values[0].clone());
        assert_eq!(response("-7", values.clone()), unknown);
        let SearchCounter::Counter(last) = &mut values[4];
        last.filter = MessagesFilter::InputMessagesFilterVideo;
        assert_eq!(response("-7", values.clone()), unknown);
        values.push(values[0].clone());
        assert_eq!(response("-7", values), unknown);
    }

    #[test]
    fn checked_count_boundaries() {
        assert_eq!(estimate(rows([0; 5])), Some(0));
        assert_eq!(estimate(rows([1, 1, -1, 1, 1])), None);
        assert_eq!(estimate(rows([i32::MAX, 0, 0, 0, 0])), Some(i32::MAX));
        assert_eq!(estimate(rows([i32::MAX, 0, 0, 0, 1])), None);
    }
}
