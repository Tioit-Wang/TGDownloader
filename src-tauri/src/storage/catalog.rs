//! Persistent browsing index. No subscription or queue side effects.
pub(super) const SCHEMA: &str = "
CREATE TABLE catalog_roots(
 account INTEGER PRIMARY KEY REFERENCES accounts(id), root TEXT NOT NULL, epoch INTEGER NOT NULL
) STRICT;
CREATE TABLE catalog_groups(
 id INTEGER PRIMARY KEY, account INTEGER NOT NULL REFERENCES catalog_roots(account),
 peer INTEGER NOT NULL CHECK(peer<0), revision INTEGER NOT NULL DEFAULT 0,
 reviewed INTEGER NOT NULL DEFAULT 0, UNIQUE(account,peer)
) STRICT;
CREATE TABLE catalog_ranges(
 scope INTEGER NOT NULL REFERENCES catalog_groups(id), lo INTEGER NOT NULL CHECK(lo>=1),
 hi INTEGER NOT NULL CHECK(hi>=lo), PRIMARY KEY(scope,lo)
) STRICT;
CREATE VIEW catalog_gaps AS SELECT scope,hi+1 AS lo,next_lo-1 AS hi FROM
 (SELECT *,lead(lo) OVER(PARTITION BY scope ORDER BY lo) next_lo FROM catalog_ranges)
 WHERE hi+1<next_lo;
CREATE TABLE catalog_items(
 id INTEGER PRIMARY KEY, scope INTEGER NOT NULL REFERENCES catalog_groups(id),
 message INTEGER NOT NULL CHECK(message>0), item INTEGER NOT NULL CHECK(item>=0),
 published INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, origin TEXT NOT NULL,
 current_version TEXT NOT NULL, remote TEXT NOT NULL CHECK(remote IN ('normal','deleted','replaced','denied','unknown')),
 UNIQUE(scope,message,item)
) STRICT;
CREATE INDEX catalog_date ON catalog_items(scope,published DESC,message DESC,item DESC);
CREATE INDEX catalog_type ON catalog_items(scope,kind,published DESC,message DESC,item DESC);
CREATE INDEX catalog_review ON catalog_items(scope,id);
CREATE TABLE catalog_versions(
 resource INTEGER NOT NULL REFERENCES catalog_items(id), version TEXT NOT NULL, created INTEGER NOT NULL DEFAULT(unixepoch()),
 PRIMARY KEY(resource,version)
) STRICT;
CREATE TABLE catalog_sources(
 resource INTEGER NOT NULL, version TEXT NOT NULL, source TEXT NOT NULL, quality TEXT NOT NULL,
 PRIMARY KEY(resource,version,source), FOREIGN KEY(resource,version) REFERENCES catalog_versions(resource,version)
) STRICT;
CREATE TABLE catalog_files(
 resource INTEGER NOT NULL, version TEXT NOT NULL, source TEXT NOT NULL, root TEXT NOT NULL,
 relative TEXT NOT NULL, digest TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(resource,version,source,root),
 FOREIGN KEY(resource,version,source) REFERENCES catalog_sources(resource,version,source)
) STRICT;";

use super::{Error, Result, Store};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub mod anchor;
pub(crate) mod estimates;
pub mod feed;
mod files;
mod pages;
pub(crate) mod receipts;
mod review;
pub mod search;
pub mod versions;
pub use files::*;
pub use pages::*;
pub use review::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    pub account: i64,
    pub peer: i64,
    pub epoch: i64,
    pub revision: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Key {
    pub message: i32,
    pub item: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Video,
    Image,
    Gif,
    Audio,
    Archive,
    Document,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Remote {
    Normal,
    Deleted,
    Replaced,
    Denied,
    Unknown,
}

fn label<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .expect("catalog enum")
        .as_str()
        .expect("unit variant")
        .into()
}
fn variant<T: serde::de::DeserializeOwned>(row: &rusqlite::Row, col: usize) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(row.get(col)?)).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(col, rusqlite::types::Type::Text, Box::new(e))
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Source {
    pub source: String,
    pub quality: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resource {
    pub key: Key,
    pub published: i64,
    pub kind: Kind,
    pub title: String,
    pub origin: String,
    pub version: String,
    pub sources: Vec<Source>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Local {
    None,
    OtherDirectory,
    Missing,
    Available,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Card {
    pub key: Key,
    pub published: i64,
    pub kind: Kind,
    pub title: String,
    pub origin: String,
    pub version: String,
    pub remote: Remote,
    pub local: Local,
    pub versions: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Anchor {
    pub published: i64,
    pub key: Key,
}

fn active(db: &Connection, account: i64) -> Result<()> {
    if account <= 0
        || !db
            .prepare("SELECT 1 FROM active_accounts WHERE id=?")?
            .exists([account])?
    {
        return Err(Error::WrongAccount);
    }
    Ok(())
}
fn scope(db: &Connection, t: Ticket) -> Result<(i64, String)> {
    active(db, t.account)?;
    db.query_row(
        "SELECT g.id,r.root FROM catalog_groups g JOIN catalog_roots r USING(account)
        WHERE account=? AND peer=? AND epoch=? AND revision=?",
        params![t.account, t.peer, t.epoch, t.revision],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or(Error::StalePage)
}
fn advance(db: &Connection, id: i64, mut t: Ticket) -> Result<Ticket> {
    db.execute(
        "UPDATE catalog_groups SET revision=revision+1 WHERE id=?",
        [id],
    )?;
    t.revision += 1;
    Ok(t)
}
impl Store {
    /// Only the trusted workspace controller selects a root. Every selection fences outstanding work, even A-B-A.
    pub fn catalog_select_root(&self, account: i64, root: &Path) -> Result<()> {
        let root = root.canonicalize().map_err(|_| Error::StalePage)?;
        if !root.is_dir() {
            return Err(Error::StalePage);
        }
        let root = root
            .into_os_string()
            .into_string()
            .map_err(|_| Error::StalePage)?;
        self.call(move |db|{
            let tx=db.transaction()?; active(&tx,account)?;
            tx.execute("INSERT INTO catalog_roots VALUES(?,?,1) ON CONFLICT(account) DO UPDATE SET root=excluded.root,epoch=epoch+1",params![account,root])?;
            tx.commit()?; Ok(())
        })
    }
    pub fn catalog_ticket(&self, account: i64, peer: i64) -> Result<Ticket> {
        self.call(move |db|{
            let tx=db.transaction()?; active(&tx,account)?;
            if peer>=0 || !tx.prepare("SELECT 1 FROM catalog_roots WHERE account=?")?.exists([account])? {return Err(Error::StalePage)}
            tx.execute("INSERT INTO catalog_groups(account,peer) VALUES(?,?) ON CONFLICT DO NOTHING",params![account,peer])?;
            let ticket=tx.query_row("SELECT epoch,revision FROM catalog_groups JOIN catalog_roots USING(account) WHERE account=? AND peer=?",params![account,peer],|r|Ok(Ticket{account,peer,epoch:r.get(0)?,revision:r.get(1)?}))?;
            tx.commit()?; Ok(ticket)
        })
    }
    /// Fence pending requests on leave, untrack, or cancellation (not conditional on a previous revision).
    pub fn catalog_cancel(&self, account: i64, peer: i64) -> Result<()> {
        self.call(move |db| {
            active(db, account)?;
            db.execute(
                "UPDATE catalog_groups SET revision=revision+1 WHERE account=? AND peer=?",
                params![account, peer],
            )?;
            Ok(())
        })
    }
    /// Descending keyset pagination; local state is last observed, never an authorization to open a path.
    pub fn catalog_list(
        &self,
        t: Ticket,
        kind: Option<Kind>,
        after: Option<Anchor>,
        limit: u32,
    ) -> Result<Vec<Card>> {
        self.call(move|db|{
            let (id,root)=scope(db,t)?;
            let mut sql=String::from("SELECT message,item,published,kind,title,origin,current_version,remote,
                (SELECT count(*) FROM catalog_versions WHERE resource=i.id),
                (SELECT max(CASE WHEN root<>?2 THEN 1 WHEN missing THEN 2 ELSE 3 END) FROM catalog_files WHERE resource=i.id AND version=current_version)
                FROM catalog_items i WHERE scope=?1 AND (remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id))");
            let mut args:Vec<rusqlite::types::Value>=vec![id.into(),root.into()];
            if let Some(k)=kind {sql.push_str(" AND kind=?");args.push(label(&k).into());}
            if let Some(a)=after {sql.push_str(" AND (published,message,item)<(?,?,?)");args.extend([a.published.into(),a.key.message.into(),a.key.item.into()]);}
            sql.push_str(" ORDER BY published DESC,message DESC,item DESC LIMIT ?");args.push(limit.min(500).into());
            let mut q=db.prepare(&sql)?;
            Ok(q.query_map(rusqlite::params_from_iter(args),|r|Ok(Card{key:Key{message:r.get(0)?,item:r.get(1)?},published:r.get(2)?,kind:variant(r,3)?,title:r.get(4)?,origin:r.get(5)?,version:r.get(6)?,remote:variant(r,7)?,versions:r.get(8)?,local:match r.get::<_,Option<i64>>(9)?{Some(3)=>Local::Available,Some(2)=>Local::Missing,Some(1)=>Local::OtherDirectory,_=>Local::None}}))?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
}

#[cfg(test)]
mod tests;
