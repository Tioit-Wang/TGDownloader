//! Subscription evidence is independent from browsing ranges and task ownership.
use super::{Connection, Error, OptionalExtension, Result, Store, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
mod rules;
pub use rules::Rule;
mod control;
pub use control::{Control, State};
pub mod activity;
mod pages;
mod revisions;
#[cfg(test)]
mod tests;

pub const ACTIVITY_SCHEMA: &str = include_str!("discovery/activity.sql");

pub(super) const SCHEMA:&str="
CREATE TABLE discovery_defaults(account INTEGER PRIMARY KEY REFERENCES accounts(id),revision INTEGER NOT NULL,rules TEXT NOT NULL CHECK(json_valid(rules))) STRICT;
CREATE TABLE discovery_state(
 account INTEGER NOT NULL,peer INTEGER NOT NULL,grant_revision INTEGER NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1, rules TEXT CHECK(rules IS NULL OR json_valid(rules)),
 watermark INTEGER NOT NULL CHECK(watermark>0),cursor INTEGER,ceiling INTEGER,
 last_event INTEGER NOT NULL DEFAULT 0,pause_head INTEGER,pause_event INTEGER,
 index_paused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account,peer),
 FOREIGN KEY(account,peer) REFERENCES tracking_grant_scope(account,peer),
 CHECK((cursor IS NULL)=(ceiling IS NULL)),CHECK(cursor IS NULL OR (cursor>watermark AND cursor<=ceiling))) STRICT;
CREATE TABLE discovery_intervals(
 account INTEGER NOT NULL,peer INTEGER NOT NULL,grant_revision INTEGER NOT NULL,
 start INTEGER NOT NULL,stop INTEGER NOT NULL CHECK(stop>=start),
 event_start INTEGER NOT NULL,event_stop INTEGER NOT NULL,skip INTEGER NOT NULL) STRICT;
CREATE INDEX discovery_skip ON discovery_intervals(account,peer,grant_revision,skip,stop);
CREATE TABLE discovery_candidates(
 account INTEGER NOT NULL,peer INTEGER NOT NULL,grant_revision INTEGER NOT NULL,
 message INTEGER NOT NULL,item INTEGER NOT NULL,version TEXT NOT NULL,source TEXT NOT NULL,
 published INTEGER NOT NULL,rule_revision INTEGER NOT NULL,root TEXT NOT NULL,directory TEXT NOT NULL,
 event INTEGER,metadata TEXT NOT NULL CHECK(json_valid(metadata)),
 PRIMARY KEY(account,peer,grant_revision,message,item,version,source)) STRICT;";

pub(crate) fn activate(
    db: &Connection,
    account: i64,
    peer: i64,
    rules: Option<Rule>,
) -> Result<()> {
    let encoded = rules.map(|r| r.encode()).transpose()?;
    let changed=db.execute("INSERT INTO discovery_state(account,peer,grant_revision,rules,watermark,last_event)
        SELECT account,peer,g.revision,?,baseline,(SELECT coalesce(max(id),0) FROM catalog_replacements)
        FROM tracking_grant_scope JOIN tracking_grants g USING(account,peer) WHERE account=? AND peer=? AND enabled=1
        ON CONFLICT(account,peer) DO UPDATE SET grant_revision=excluded.grant_revision,rules=excluded.rules,
        revision=revision+1,watermark=excluded.watermark,last_event=excluded.last_event,
        cursor=NULL,ceiling=NULL,pause_head=NULL,pause_event=NULL",params![encoded,account,peer])?;
    if changed != 1 {
        return Err(Error::StalePage);
    }
    Ok(())
}

fn generation(db: &Connection, account: i64) -> Result<i64> {
    db.query_row("SELECT generation FROM login_generation WHERE (SELECT count(*) FROM active_accounts)=1 AND EXISTS(SELECT 1 FROM active_accounts WHERE id=?)",[account],|r|r.get(0)).optional()?.ok_or(Error::WrongAccount)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Fence {
    pub account: i64,
    pub peer: i64,
    pub generation: i64,
    pub grant: i64,
    pub revision: i64,
    relation: i64,
    pub epoch: i64,
    pub cursor: Option<i32>,
    watermark: i32,
    ceiling: Option<i32>,
    last_event: i64,
    paused: Option<i32>,
    global: i64,
}
fn fence(db: &Connection, account: i64, peer: i64) -> Result<Fence> {
    let generation = generation(db, account)?;
    db.query_row("SELECT g.revision,d.revision,t.revision,r.epoch,d.cursor,d.watermark,d.ceiling,d.last_event,d.pause_head,coalesce(f.revision,0)
        FROM discovery_state d JOIN tracking_grants g USING(account,peer) JOIN tracked_groups t USING(account,peer)
        JOIN tracking_grant_scope s USING(account,peer) JOIN catalog_roots r USING(account) LEFT JOIN discovery_defaults f USING(account)
        WHERE d.account=? AND d.peer=? AND t.removed_at IS NULL AND t.permission='allowed' AND g.enabled=1
        AND g.revision=d.grant_revision AND r.root=s.root AND d.watermark>=s.baseline
        AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=d.account AND until_time>unixepoch())",
        [account,peer],|r|Ok(Fence{account,peer,generation,grant:r.get(0)?,revision:r.get(1)?,relation:r.get(2)?,epoch:r.get(3)?,cursor:r.get(4)?,watermark:r.get(5)?,ceiling:r.get(6)?,last_event:r.get(7)?,paused:r.get(8)?,global:r.get(9)?})).optional()?.ok_or(Error::StalePage)
}
impl Fence {
    pub(crate) fn check(self, db: &Connection) -> Result<()> {
        (fence(db, self.account, self.peer)? == self)
            .then_some(())
            .ok_or(Error::StalePage)
    }
    pub(crate) fn active(self) -> bool {
        self.paused.is_none()
    }
}
impl Store {
    pub(crate) fn discovery_fence(&self, account: i64, peer: i64) -> Result<Fence> {
        self.call(move |db| fence(db, account, peer))
    }
    pub fn index_paused(&self, account: i64, peer: i64) -> Result<bool> {
        self.call(move |db| {
            Ok(db
                .prepare(
                    "SELECT 1 FROM discovery_state d JOIN tracking_grants g USING(account,peer) WHERE account=? AND peer=? AND index_paused=1 AND g.enabled=1 AND g.revision=d.grant_revision",
                )?
                .exists([account, peer])?)
        })
    }
}
