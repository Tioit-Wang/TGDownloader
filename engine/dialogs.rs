use super::{Account, Chat, Result, control_error, e};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
struct Row {
    #[serde(flatten)]
    chat: Chat,
    archived: bool,
}

#[derive(Default)]
pub(super) struct Snapshot {
    generation: u64,
    rows: Vec<Row>,
    seen: HashSet<String>,
}

impl Snapshot {
    fn add(&mut self, chat: Chat, archived: bool) {
        if matches!(chat.kind, "group" | "supergroup" | "channel")
            && self.seen.insert(chat.id.clone())
        {
            self.rows.push(Row { chat, archived });
        }
    }

    fn page(&self, cursor: Option<&str>, limit: usize) -> Result<serde_json::Value> {
        if !(1..=100).contains(&limit) {
            return Err("invalid_limit");
        }
        let start = match cursor {
            None => 0,
            Some(token) => {
                let (generation, index) = token.split_once(':').ok_or("invalid_cursor")?;
                if generation != self.generation.to_string() || self.generation == 0 {
                    return Err("stale_cursor");
                }
                index.parse::<usize>().map_err(|_| "invalid_cursor")?
            }
        };
        if start > self.rows.len() {
            return Err("invalid_cursor");
        }
        let end = (start + limit).min(self.rows.len());
        let next = (end < self.rows.len()).then(|| format!("{}:{end}", self.generation));
        Ok(
            serde_json::json!({"items": &self.rows[start..end], "next":next, "total":self.rows.len()}),
        )
    }
}

impl Account<'_> {
    pub async fn dialogs(&self, cursor: Option<&str>, limit: usize) -> Result<serde_json::Value> {
        if !(1..=100).contains(&limit) {
            return Err("invalid_limit");
        }
        let mut current = self.dialogs.lock().await;
        if cursor.is_none() {
            let mut fresh = Snapshot {
                generation: current.generation.checked_add(1).ok_or("cursor_overflow")?,
                ..Default::default()
            };
            let mut iter = self.client.iter_dialogs();
            while let Some(item) = match iter.next_buffered_dialog() {
                Some(item) => item.map_err(|_| "dialog_buffer")?,
                None => self
                    .pool
                    .control_rpc(|| iter.next())
                    .await
                    .map_err(control_error)?,
            } {
                let e::Dialog::Dialog(raw) = &item.raw else {
                    continue;
                };
                let archived = raw.folder_id == Some(1);
                if let Ok(dialog) = Self::dialog(item.peer()).await {
                    fresh.add(self.retain(dialog).chat, archived);
                }
            }
            *current = fresh;
        }
        current.page(cursor, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn chat(id: &str, kind: &'static str) -> Chat {
        Chat {
            id: id.into(),
            kind,
            title: Some("同名群".into()),
            username: None,
            protected: kind == "channel",
            forum: false,
            premium: false,
            linked_id: None,
        }
    }
    #[test]
    fn groups_archive_duplicates_and_page_replay() {
        let mut s = Snapshot {
            generation: 1,
            ..Default::default()
        };
        for (id, kind, archive) in [
            ("-1", "group", false),
            ("2", "private", false),
            ("-1003", "supergroup", true),
            ("-1", "group", false),
            ("-1004", "channel", false),
            ("5", "bot", false),
        ] {
            s.add(chat(id, kind), archive);
        }
        let first = s.page(None, 2).unwrap();
        assert_eq!(first["total"], 3);
        assert_eq!(first["items"][0]["kind"], "group");
        assert_eq!(first["items"][1]["kind"], "supergroup");
        assert_eq!(first["items"][1]["archived"], true);
        let cursor = first["next"].as_str();
        let last = s.page(cursor, 2).unwrap();
        assert_eq!(last["items"][0]["kind"], "channel");
        assert_eq!(last["items"][0]["protected"], true);
        assert!(last["next"].is_null());
        assert_eq!(s.page(cursor, 2).unwrap(), last);
        s.generation += 1;
        assert_eq!(s.page(cursor, 2).unwrap_err(), "stale_cursor");
    }
    #[test]
    fn empty_range_invalid_cursor_and_bounds() {
        let s = Snapshot {
            generation: 1,
            ..Default::default()
        };
        assert_eq!(s.page(None, 100).unwrap()["total"], 0);
        for limit in [0, 101] {
            assert_eq!(s.page(None, limit).unwrap_err(), "invalid_limit");
        }
        for token in ["1:999", "bad", "1:-1"] {
            assert_eq!(s.page(Some(token), 1).unwrap_err(), "invalid_cursor");
        }
    }
}
