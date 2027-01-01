//! Profile preferences are independent of grants and never enable a schedule.
use super::{Result, Store, params};
use serde::{Deserialize, Serialize};

pub(crate) const SCHEMA: &str = "CREATE TABLE tray_policy(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 indexing INTEGER NOT NULL CHECK(indexing IN (0,1)),
 covers INTEGER NOT NULL CHECK(covers IN (0,1)),
 subscriptions INTEGER NOT NULL CHECK(subscriptions IN (0,1))) STRICT;
 INSERT INTO tray_policy VALUES(1,1,1,1);";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub index: bool,
    pub cover: bool,
    pub subscription: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Scope {
    pub account: i64,
    pub generation: i64,
    pub epoch: i64,
    pub port: u16,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Group {
    pub peer: i64,
    pub revision: i64,
    pub removed: bool,
    pub grant: Option<i64>,
    pub index_paused: bool,
    pub gap: bool,
}
impl Store {
    pub(crate) fn tray_policy(&self, settings: Option<Settings>) -> Result<Settings> {
        self.call(move |db| {
            if let Some(s) = settings {
                db.execute(
                    "UPDATE tray_policy SET indexing=?,covers=?,subscriptions=? WHERE singleton=1",
                    params![s.index, s.cover, s.subscription],
                )?;
            }
            Ok(db.query_row(
                "SELECT indexing,covers,subscriptions FROM tray_policy WHERE singleton=1",
                [],
                |r| {
                    Ok(Settings {
                        index: r.get(0)?,
                        cover: r.get(1)?,
                        subscription: r.get(2)?,
                    })
                },
            )?)
        })
    }
    // No catalog counts or serialized media on the clock's hot path. A removed
    // peer still needs browse_scope's connection-local visit before any I/O.
    pub(crate) fn cadence_groups(
        &self,
        account: i64,
        root: String,
        default: u16,
    ) -> Result<(Scope, bool, Vec<Group>)> {
        self.call(move |db| {
            let tx=db.transaction()?;
            let (scope,cooling)=tx.query_row("SELECT l.generation,r.epoch,coalesce(p.port,?),
                EXISTS(SELECT 1 FROM platform_wait WHERE account=r.account AND until_time>unixepoch())
                FROM active_accounts a JOIN catalog_roots r ON r.account=a.id CROSS JOIN login_generation l
                LEFT JOIN account_proxy p ON p.account=a.id WHERE a.id=? AND r.root=? AND (SELECT count(*) FROM active_accounts)=1",
                params![default,account,root],|r|Ok((Scope{account,generation:r.get(0)?,epoch:r.get(1)?,port:r.get(2)?},r.get(3)?)))?;
            let mut q=tx.prepare("SELECT t.peer,t.revision,t.removed_at IS NOT NULL,
                CASE WHEN t.removed_at IS NULL AND d.pause_head IS NULL AND d.watermark>=s.baseline AND s.root=r.root THEN d.grant_revision END,
                coalesce(p.index_paused OR p.paused OR p.globally_paused,0),
                d.cursor IS NOT NULL AND d.pause_head IS NULL AND d.watermark>=s.baseline AND s.root=r.root
                FROM tracked_groups t JOIN catalog_roots r USING(account)
                LEFT JOIN sync_policy p USING(account,peer)
                LEFT JOIN tracking_grants g USING(account,peer)
                LEFT JOIN tracking_grant_scope s USING(account,peer)
                LEFT JOIN discovery_state d ON d.account=t.account AND d.peer=t.peer AND g.enabled=1 AND g.revision=d.grant_revision
                WHERE t.account=? AND t.permission='allowed' AND json_type(t.dialog,'$.protected') IN ('false','true')
                AND json_extract(t.dialog,'$.id')=CAST(t.peer AS TEXT) AND json_extract(t.dialog,'$.kind') IN ('group','supergroup','channel') ORDER BY t.peer")?;
            let groups=q.query_map([account],|r|Ok(Group{peer:r.get(0)?,revision:r.get(1)?,removed:r.get(2)?,grant:r.get(3)?,index_paused:r.get(4)?,gap:r.get(5)?}))?.collect::<rusqlite::Result<_>>()?;
            Ok((scope,cooling,groups))
        })
    }
}
