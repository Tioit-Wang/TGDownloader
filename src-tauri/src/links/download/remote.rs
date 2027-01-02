//! Scoped subscription validation. Absence, malformed replies and transport
//! errors are never deletion receipts.
use super::*;
use crate::storage::{
    access::{Evidence, Start},
    queue::Job,
};

pub(super) const DELETED: &str = "远端已删除";
pub(super) const DENIED: &str = "群组访问暂停";

pub(super) fn validate(worker: &mut Worker, db: &Store, job: &Job) -> Result<()> {
    let row = &job.row;
    let peer = row["peer"].as_str().ok_or(DENIED)?;
    let message = row["message_id"].as_i64().ok_or(DENIED)?;
    let Start::Probe(ticket) = db
        .access_start(job.account, peer.parse().map_err(|_| DENIED)?, None)
        .map_err(|_| NETWORK)?
    else {
        return Err(NETWORK);
    };
    let result = (|| {
        ticket.live(db).map_err(|_| NETWORK)?;
        let id = worker
            .send(
                json!({"method":"catalog_review","peer":peer,"ids":[message]}),
                Duration::from_secs(40),
            )
            .map_err(ipc_failure)?;
        let event = worker.receive().map_err(ipc_failure)?;
        if event.id != id {
            return Err(NETWORK);
        }
        if event.kind == Kind::Error {
            return Err(match event.data.as_str().unwrap_or_default() {
                "channel_private" => DENIED,
                "content_protected" => "资源访问待核验",
                PLATFORM_WAIT => PLATFORM_WAIT,
                code if crate::workspace::expired(code) => crate::workspace::EXPIRED,
                _ => NETWORK,
            });
        }
        let answer = event.data;
        if event.kind != Kind::Result
            || answer["peer"] != peer
            || answer["rows"].as_array().map(Vec::len) != Some(1)
        {
            return Err(NETWORK);
        }
        let entry = &answer["rows"][0];
        if entry["id"] != message {
            return Err(NETWORK);
        }
        let msg = &entry["message"];
        match entry["state"].as_str() {
            Some("deleted") if entry.get("message").is_none() => Err(DELETED),
            Some("present") if msg["id"] == message && msg["chat"]["id"] == peer => {
                check_message(msg)?;
                paths::validate(row, msg)
            }
            _ => Err(NETWORK),
        }
    })();
    let evidence = match result {
        Err(DENIED) => Evidence::Lost,
        Err(
            NETWORK | PLATFORM_WAIT | EXPIRY_UNKNOWN | "资源访问待核验" | crate::workspace::EXPIRED,
        ) => Evidence::Unavailable,
        _ => Evidence::Allowed,
    };
    let finished = ticket.finish(db, evidence);
    if result == Err(PLATFORM_WAIT) {
        return result;
    }
    if finished.map_err(|_| NETWORK)?["status"] == "cooling" {
        return Err(NETWORK);
    }
    result
}
