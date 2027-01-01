//! Bridge a verified dialog to the durable browsing index. No download or subscription API.
use super::{Filter, Result, history::Candidate};
use crate::storage::{
    Store,
    catalog::{Key, Kind, Page, Resource, Source, Span, Ticket},
};
use serde_json::Value;
use std::collections::HashMap;

// Telegram supplies optional Unix seconds, not a local fetch time. A malformed
// clock must not fence off every subsequent update in catalog::versions.
fn edit_date(msg: &Value) -> Result<Option<i32>> {
    let edit = &msg["edit_date"];
    if edit.is_null() {
        return Ok(None);
    }
    edit.as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n > 0)
        .map(Some)
        .ok_or("消息编辑时间无效")
}

fn source(row: &Value) -> Result<Source> {
    // Match engine/selection.rs::parse_media. An alias such as document:01
    // would otherwise be a distinct source but map to document:1's file.
    let id = row["media_id"].as_str().ok_or("缺少媒体身份")?;
    let (kind, raw) = id.split_once(':').ok_or("媒体身份无效")?;
    if !matches!(kind, "photo" | "document")
        || !raw
            .parse::<i64>()
            .is_ok_and(|n| n > 0 && n.to_string() == raw)
    {
        return Err("媒体身份无效");
    }
    let edge = row["width"]
        .as_u64()
        .unwrap_or(0)
        .min(row["height"].as_u64().unwrap_or(0));
    Ok(Source {
        source: id.to_owned(),
        quality: if edge == 0 {
            "original".into()
        } else {
            format!("{edge}p")
        },
    })
}
fn resource(row: &mut Value, edited: Option<i32>) -> Result<Resource> {
    if let Some(seconds) = edited {
        row["edit_date"] = seconds.into();
    }
    let key = Key {
        message: row["message_id"]
            .as_i64()
            .and_then(|m| i32::try_from(m).ok())
            .ok_or("缺少消息编号")?,
        item: 0,
    };
    let main = source(row)?;
    // This is the observed primary, not necessarily the durable version:
    // versions::resolve preserves the latter when any source overlaps.
    let version = main.source.clone();
    let mut sources = vec![main];
    let variants = match &row["variants"] {
        Value::Null => &[][..],
        Value::Array(list) => list.as_slice(),
        _ => return Err("备选媒体列表无效"),
    };
    for variant in variants {
        let alt = source(variant)?;
        if alt.source != version
            && !(version.starts_with("document:") && alt.source.starts_with("document:"))
        {
            return Err("备选媒体身份不匹配");
        }
        if !sources.iter().any(|s| s.source == alt.source) {
            sources.push(alt)
        }
    }
    let kind = match row["kind"].as_str() {
        Some("video") => Kind::Video,
        Some("photo" | "image") => Kind::Image,
        Some("gif") => Kind::Gif,
        Some("audio") => Kind::Audio,
        _ => match row["mime"].as_str().unwrap_or_default() {
            "application/zip"
            | "application/gzip"
            | "application/x-tar"
            | "application/x-7z-compressed"
            | "application/vnd.rar"
            | "application/x-rar-compressed"
            | "application/x-xz" => Kind::Archive,
            "application/pdf" | "application/msword" | "application/epub+zip" => Kind::Document,
            mime if mime.starts_with("text/")
                || mime.starts_with("application/vnd.openxmlformats-officedocument.") =>
            {
                Kind::Document
            }
            _ => match row["name"]
                .as_str()
                .and_then(|n| n.rsplit_once('.'))
                .map(|(_, ext)| ext.to_ascii_lowercase())
                .as_deref()
            {
                Some("zip" | "7z" | "rar" | "tar" | "gz" | "xz") => Kind::Archive,
                Some("pdf" | "doc" | "docx" | "txt" | "xlsx" | "xls" | "pptx" | "csv" | "epub") => {
                    Kind::Document
                }
                _ => Kind::Other,
            },
        },
    };
    let title = row["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| row["caption"].as_str())
        .unwrap_or_default()
        .into();
    Ok(Resource {
        key,
        published: row["date"].as_i64().ok_or("缺少发布时间")?,
        kind,
        title,
        origin: row["peer"].as_str().ok_or("来源缺失")?.into(),
        version,
        sources,
    })
}

/// Authoritative bounds come from scanned messages, including non-media and expiring
/// items. A filtered or transport-empty page must never bridge a history gap.
pub(crate) fn scanned_page(
    ticket: Ticket,
    raw: Value,
    before: Option<i32>,
) -> Result<Option<(Page, Vec<Value>)>> {
    let peer = ticket.peer.to_string();
    let items = raw["items"].as_array().ok_or("历史页无效")?;
    // Only the engine can attest that an unfiltered descending scan exhausted
    // the visible history. Never infer this from an empty media/transport page.
    let exhausted = if let Some(end) = raw.get("history_end_before") {
        if !items.is_empty()
            || raw.get("next_cursor") != Some(&Value::Null)
            || !before.is_some_and(|n| n > 1 && end == n)
        {
            return Err("历史末页位置不匹配");
        }
        true
    } else {
        false
    };
    let bounds = items.first().zip(items.last()).and_then(|(a, b)| {
        Some(Span {
            hi: i32::try_from(a["id"].as_i64()?).ok()?,
            lo: i32::try_from(b["id"].as_i64()?).ok()?,
        })
    });
    // Candidate validates peer and strictly descending IDs, but filters out
    // expiring and non-media messages. Never zip raw items with output rows.
    let edits: HashMap<_, _> = items
        .iter()
        .filter(|m| !m["edit_date"].is_null())
        .filter_map(|m| Some((m["id"].as_i64()?, edit_date(m))))
        .collect();
    let mut page = Candidate::new(before)?.page(&peer, raw, &Filter::browsing())?;
    let cursor = before.map(|n| n - 1);
    // The engine's continuation is the last inspected ID, including omitted
    // empty messages. A bare empty response gives no evidence of coverage.
    let scanned = match (bounds, cursor, page.next) {
        (Some(span), _, next) => Span {
            hi: cursor.unwrap_or(span.hi),
            lo: next.unwrap_or(span.lo),
        },
        (None, Some(hi), None) if exhausted => Span { lo: 1, hi },
        (None, Some(hi), Some(lo)) if lo <= hi => Span { lo, hi },
        _ => return Ok(None),
    };
    let mut resources = Vec::with_capacity(page.rows.len());
    for row in &mut page.rows {
        let id = row["message_id"].as_i64().ok_or("缺少消息编号")?;
        let edited = edits.get(&id).copied().unwrap_or(Ok(None))?;
        resources.push(resource(row, edited)?);
    }
    Ok(Some((
        Page {
            account: ticket.account,
            peer: ticket.peer,
            cursor,
            scanned,
            resources,
        },
        page.rows,
    )))
}

pub(super) fn review_history(
    db: &Store,
    t: Ticket,
    generation: i64,
    revision: i64,
    fetch: impl FnOnce(Value) -> Result<Value>,
) -> Result<Ticket> {
    use crate::storage::catalog::{Observation, Remote};
    let keys = db
        .review_batch(t, generation, revision)
        .map_err(|_| "跟踪状态已变更")?;
    if keys.is_empty() {
        return Ok(t);
    }
    let peer = t.peer.to_string();
    let ids: Vec<_> = keys.iter().map(|k| k.message).collect();
    let answer = fetch(serde_json::json!({"method":"catalog_review","peer":peer,"ids":ids}))?;
    let rows = answer["rows"]
        .as_array()
        .filter(|rows| rows.len() == keys.len() && answer["peer"] == peer)
        .ok_or("复核响应范围错误")?;
    let mut batch = Vec::with_capacity(keys.len());
    for (key, entry) in keys.into_iter().zip(rows) {
        if key.item != 0 || entry["id"] != key.message {
            return Err("复核消息不匹配");
        }
        let msg = &entry["message"];
        let observation = match entry["state"].as_str() {
            Some("deleted") if entry.get("message").is_none() => {
                Observation::Unavailable(Remote::Deleted)
            }
            Some("unknown") => Observation::Unavailable(Remote::Unknown),
            Some("present") if msg["id"] == key.message && msg["chat"]["id"] == peer => {
                match Filter::browsing().select(msg) {
                    Ok(mut row) => Observation::Media(resource(&mut row, edit_date(msg)?)?, row),
                    Err(super::EXPIRY_UNKNOWN) => return Err(super::EXPIRY_UNKNOWN),
                    Err(_) if msg["expiring"] == true => Observation::Unavailable(Remote::Denied),
                    Err(_) => Observation::Unavailable(Remote::Unknown),
                }
            }
            _ => return Err("复核消息不匹配"),
        };
        batch.push((key, observation));
    }
    db.apply_review(t, generation, revision, batch)
        .map_err(|_| "复核结果过期或写入失败")
}

/// A count is an optional hint. A bad counter result must not undo the
/// committed head or turn an unknown scope into zero resources. Platform
/// waits, however, always propagate through the normal account-wide gate.
pub(crate) fn count_hint(
    db: &Store,
    ticket: Ticket,
    generation: i64,
    revision: i64,
    worker: &mut crate::ipc::Worker,
) -> Result<bool> {
    if db.cooling(ticket.account).map_err(|_| "冷却状态异常")? {
        return Err("平台等待尚未结束");
    }
    db.check_tracked_page(ticket, generation, revision)
        .map_err(|_| "跟踪状态已变更")?;
    let progress = db.catalog_progress(ticket).map_err(|_| "资源页已过期")?;
    if !progress.covered.is_empty() && progress.next.is_none() {
        return Ok(false);
    }
    let result = super::query(
        worker,
        serde_json::json!({"method":"catalog_counts","peer":ticket.peer.to_string()}),
    );
    let answer = match result {
        Err(super::PLATFORM_WAIT) => super::enforce_wait(db, ticket.account, worker, result)?,
        Err(super::NETWORK | "读取失败，请稍后重试") => return Ok(false),
        other => other?,
    };
    db.record_estimate(ticket, generation, revision, answer)
        .map_err(|_| "统计结果无效或已过期")?;
    Ok(true)
}

#[cfg(test)]
mod counts;

/// The caller holds the desktop metadata lane across the fresh check and this fetch.
pub(crate) fn prepare(
    db: &Store,
    account: i64,
    generation: i64,
    peer: i64,
    revision: i64,
    fetch: impl FnOnce(Value) -> Result<Value>,
) -> Result<Option<Ticket>> {
    if !db
        .tracking_pending(account, generation)
        .map_err(|_| "账号已切换")?
        .contains(&(peer, revision))
    {
        return Ok(None);
    }
    let ticket = db
        .catalog_ticket(account, peer)
        .map_err(|_| "资源目录未就绪")?;
    let data = fetch(Candidate::new(None)?.request(&peer.to_string()))?;
    let page = scanned_page(ticket, data, None)?;
    if !db
        .tracking_pending(account, generation)
        .map_err(|_| "账号已切换")?
        .contains(&(peer, revision))
    {
        return Ok(None);
    }
    let ticket = match page {
        Some((page, rows)) => db
            .catalog_commit_preview(ticket, page, rows)
            .map_err(|_| "资源页已过期或写入失败")?,
        None => ticket,
    };
    // Only acknowledge after the durable page and its local count are readable.
    db.catalog_progress(ticket)
        .map_err(|_| "读取收录进度失败")?;
    db.ack_preparation(account, generation, peer, revision)
        .map(|ack| ack.then_some(ticket))
        .map_err(|_| "更新准备进度失败")
}

#[cfg(test)]
mod tests;
