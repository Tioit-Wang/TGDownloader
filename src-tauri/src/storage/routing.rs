//! Decisions belong to the discovery candidate, not a task or a file receipt.
//! Only the caller enqueues, in the same IMMEDIATE transaction as route().
use super::{Error, Result, Store};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};
mod evidence;
use evidence::{Local, best, local};
pub mod review;
#[cfg(test)]
mod tests;

pub(super) const SCHEMA: &str = r#"
CREATE TABLE subscription_routes(
 candidate_id INTEGER PRIMARY KEY, account INTEGER NOT NULL, peer INTEGER NOT NULL,
 grant_revision INTEGER NOT NULL, message INTEGER NOT NULL, item INTEGER NOT NULL,
 version TEXT NOT NULL, source TEXT NOT NULL,
 policy TEXT NOT NULL CHECK(policy IN ('mark','review')),
 policy_source TEXT NOT NULL CHECK(policy_source IN ('global','group')),
 action TEXT NOT NULL CHECK(action IN ('download','review','reuse','ignored','manual')),
 marked INTEGER NOT NULL CHECK(marked IN (0,1)),
 relation TEXT NOT NULL CHECK(relation IN ('exact','other_quality','similar','cover_only','none')),
 task_id INTEGER, evidence TEXT NOT NULL CHECK(json_valid(evidence)), created INTEGER NOT NULL,
 CHECK(action NOT IN ('review','manual','ignored') OR (relation='similar' AND task_id IS NOT NULL)),
 CHECK(action<>'reuse' OR (relation IN ('exact','other_quality') AND task_id IS NOT NULL))
) STRICT;
CREATE INDEX subscription_review ON subscription_routes(account,action,candidate_id);
CREATE TRIGGER route_forget AFTER DELETE ON discovery_candidates BEGIN
 DELETE FROM subscription_routes WHERE candidate_id=OLD.rowid;
END;
CREATE VIEW routing_authorized AS
 SELECT c.rowid AS cid,c.*,coalesce(w.root,c.root) AS workspace,l.generation,r.epoch,t.revision AS tracked,
 coalesce(p.policy,a.policy,'mark') AS policy, iif(p.policy IS NULL,'global','group') AS policy_source,
 (d.rules IS NULL AND f.rules IS NULL AND c.rule_revision=0) AS automatic
 FROM discovery_candidates c JOIN tracking_grants g USING(account,peer)
 JOIN tracked_groups t USING(account,peer) JOIN tracking_grant_scope s USING(account,peer)
 JOIN discovery_state d USING(account,peer) JOIN catalog_roots r USING(account)
 JOIN catalog_groups h USING(account,peer) JOIN login_generation l
 LEFT JOIN workspace_roots w USING(account) LEFT JOIN discovery_defaults f USING(account)
 LEFT JOIN sharing_policy p ON p.account=c.account AND p.peer=c.peer
 LEFT JOIN sharing_policy a ON a.account=c.account AND a.peer=0
 LEFT JOIN catalog_items i ON i.scope=h.id AND i.message=c.message AND i.item=c.item
 WHERE (SELECT count(*) FROM active_accounts)=1 AND c.account IN (SELECT id FROM active_accounts)
 AND t.permission='allowed' AND t.removed_at IS NULL AND g.enabled=1 AND g.revision=c.grant_revision
 AND d.grant_revision=g.revision AND d.pause_head IS NULL AND s.root=c.root AND r.root=c.root
 AND c.item=0 AND (c.event IS NULL OR s.replacement=1)
 AND (i.id IS NULL OR (i.remote IN ('normal','replaced') AND i.current_version=c.version AND EXISTS(
 SELECT 1 FROM catalog_sources cs WHERE cs.resource=i.id AND cs.version=c.version AND cs.source=c.source)))
 AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=c.account AND until_time>unixepoch())
 AND NOT EXISTS(SELECT 1 FROM access_checks x WHERE x.account=c.account AND x.peer=c.peer
 AND x.generation=l.generation AND x.revision=t.revision AND x.retry>unixepoch());
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Decision {
    Download { marked: bool },
    Review,
    Reuse { task_id: i64 },
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut s, b| {
        write!(s, "{b:02x}").unwrap();
        s
    })
}
fn fingerprint(v: Value) -> String {
    hex(&Sha256::digest(v.to_string()))
}
struct Candidate {
    id: i64,
    account: i64,
    peer: i64,
    message: i64,
    version: String,
    source: String,
    root: String,
    workspace: String,
    policy: String,
    policy_source: String,
    automatic: bool,
    variants: Vec<Value>,
    identity: String,
    scope: String,
    info: Value,
}
impl Candidate {
    fn get(db: &Connection, id: i64) -> Result<Self> {
        let (mut c,metadata)=db.query_row("SELECT account,peer,message,version,source,root,workspace,policy,policy_source,
          EXISTS(SELECT 1 FROM discovery_rules dr WHERE dr.account=a.account AND dr.peer=a.peer
                 AND dr.revision=a.rule_revision AND dr.rules IS NULL AND dr.defaults IS NULL),
          json_array(account,peer,grant_revision,message,item,version,source,root,directory,published,event,rule_revision,metadata),
          json_array(generation,epoch,tracked),metadata FROM routing_authorized a WHERE cid=?",[id],|r|{
              Ok((Self{id,account:r.get(0)?,peer:r.get(1)?,message:r.get(2)?,version:r.get(3)?,source:r.get(4)?,root:r.get(5)?,workspace:r.get(6)?,policy:r.get(7)?,policy_source:r.get(8)?,automatic:r.get(9)?,variants:vec![],identity:fingerprint(json!(r.get::<_,String>(10)?)),scope:r.get(11)?,info:Value::Null},r.get::<_,String>(12)?))
          }).optional()?.ok_or(Error::StalePage)?;
        if Path::new(&c.workspace).canonicalize().ok().as_deref() != Some(Path::new(&c.root)) {
            return Err(Error::StalePage);
        }
        let row: Value = serde_json::from_str(&metadata).map_err(|_| Error::StalePage)?;
        if row["peer"] != c.peer.to_string()
            || row["message_id"] != c.message
            || !row["downloadBlocked"].is_null()
            || c.source.is_empty()
        {
            return Err(Error::StalePage);
        }
        let source = std::iter::once(&row)
            .chain(row["variants"].as_array().into_iter().flatten())
            .find(|s| s["media_id"] == c.source)
            .ok_or(Error::StalePage)?;
        let size = source["size"]
            .as_u64()
            .filter(|n| (1..=8 << 30).contains(n))
            .ok_or(Error::StalePage)?;
        c.automatic &= c.source == row["media_id"];
        c.info = json!({"peer":row["peer"],"message":c.message,"name":row["name"],"kind":row["kind"],"bytes":size,
         "width":source["width"],"height":source["height"],"durationMs":row["duration"].as_f64().map(|d|(d*1000.).round() as i64)});
        if c.automatic && row["kind"] == "video" {
            c.variants = row["variants"].as_array().cloned().unwrap_or_default();
        }
        Ok(c)
    }
    fn previous(&self, db: &Connection) -> Result<Option<(String, bool, Option<i64>, Value)>> {
        let row=db.query_row("SELECT action,marked,task_id,evidence FROM subscription_routes WHERE candidate_id=?",[self.id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?,r.get::<_,Option<i64>>(2)?,r.get::<_,String>(3)?))).optional()?;
        let Some((action, marked, task, raw)) = row else {
            return Ok(None);
        };
        let proof: Value = serde_json::from_str(&raw).map_err(|_| Error::StalePage)?;
        if proof["candidate"] != self.identity {
            return Err(Error::StalePage);
        }
        Ok(Some((action, marked, task, proof)))
    }
}

// The queue stores the discovery id, not a trusted local file. Recover the
// exact decision from the current authorization snapshot at lookup AND commit.
pub(super) fn pinned_task(db: &Connection, job: &super::queue::Job) -> Result<Option<i64>> {
    // Avoid expanding the authorization view for ordinary queue jobs.
    let (origin, candidate): (String, Option<i64>) = db
        .query_row(
            "SELECT origin,candidate_id FROM tasks WHERE account=? AND rowid=? AND attempt=?",
            params![job.account, job.id, job.attempt],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::StalePage)?;
    if origin != "subscription" {
        return Ok(None);
    }
    let cid = candidate.ok_or(Error::StalePage)?;
    let (id, raw): (i64, String) = db
        .query_row(
            "SELECT z.task_id,z.evidence FROM valid_candidates c
         JOIN subscription_routes z ON z.candidate_id=c.cid
         JOIN tasks t ON c.cid=t.candidate_id AND c.account=t.account AND c.peer=t.peer
          AND c.message=t.message AND c.source=t.media AND c.root=t.root
         WHERE c.cid=? AND t.rowid=? AND z.action='reuse' AND z.relation='exact' AND z.item=0",
            params![cid, job.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::StalePage)?;
    let c = Candidate::get(db, cid)?;
    let proof: Value = serde_json::from_str(&raw).map_err(|_| Error::StalePage)?;
    if proof["candidate"] != c.identity
        || c.info["bytes"] != job.row["size"]
        || !local(db, &c, id)?
            .is_some_and(|v| v.media == c.source && proof["binding"] == v.binding())
    {
        return Err(Error::StalePage);
    }
    Ok(Some(id))
}

pub(crate) fn route(tx: &Transaction<'_>, candidate_id: i64) -> Result<Decision> {
    let mut c = Candidate::get(tx, candidate_id)?;
    if let Some((action, marked, id, evidence)) = c.previous(tx)? {
        return match action.as_str() {
            "download" => Ok(Decision::Download { marked }),
            "review" | "ignored" | "manual" => Ok(Decision::Review), // never enqueue a closed decision
            "reuse" => {
                let task_id = id.ok_or(Error::StalePage)?;
                if let Some(v) = local(tx, &c, task_id)?
                    && evidence["binding"] == v.binding()
                    && !super::dedup::disputed(tx, c.account, &c.source)?
                    && v.media == c.source
                    && v.verify(&c).is_some()
                {
                    return Ok(Decision::Reuse { task_id });
                }
                tx.execute("UPDATE subscription_routes SET action='download',relation='none',task_id=NULL,marked=0,evidence=json_set(evidence,'$.invalidated',1) WHERE candidate_id=?",[c.id])?;
                Ok(Decision::Download { marked: false })
            }
            _ => Err(Error::StalePage),
        };
    }
    let hit = best(tx, &c)?;
    // Resolve automatic quality before binding the route. The receipt remains
    // evidence for its own media only, never for the originally observed main.
    let mut hit = hit;
    let mut promoted_from = None;
    if hit.promote {
        let target = hit.target.as_ref().ok_or(Error::StalePage)?;
        if tx.execute(
            "UPDATE discovery_candidates SET source=? WHERE rowid=? AND source=?",
            params![target.media, c.id, c.source],
        )? != 1
        {
            return Err(Error::StalePage);
        }
        promoted_from = Some(c.source);
        c = Candidate::get(tx, candidate_id)?;
        if c.source != target.media || c.info["bytes"] != target.bytes {
            return Err(Error::StalePage);
        }
        hit.relation = "exact";
        hit.reusable = true;
    }
    let marked = matches!(hit.relation, "similar" | "cover_only");
    let id = hit.target.as_ref().map(|v| v.id);
    let (action, decision) = if hit.reusable {
        (
            "reuse",
            Decision::Reuse {
                task_id: id.ok_or(Error::StalePage)?,
            },
        )
    } else if hit.relation == "similar" && c.policy == "review" {
        ("review", Decision::Review)
    } else {
        ("download", Decision::Download { marked })
    };
    let proof = json!({"candidate":c.identity,"binding":hit.target.as_ref().map(Local::binding),"reasons":hit.reasons,
        "local":hit.target.as_ref().map(Local::info),"automatic":c.automatic || hit.promote,"promotedFrom":promoted_from});
    tx.execute("INSERT INTO subscription_routes SELECT rowid,account,peer,grant_revision,message,item,version,source,
      ?,?,?,?,?,?,json_set(?, '$.nonce',hex(randomblob(16))),unixepoch() FROM discovery_candidates WHERE rowid=?",
        params![c.policy,c.policy_source,action,marked,hit.relation,id,proof.to_string(),candidate_id])?;
    Ok(decision)
}
