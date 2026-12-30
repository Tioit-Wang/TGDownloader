//! Revisions are scoped to one relationship, not a fetch/queue attempt. The
//! default and the override are snapshotted together, including mode-only inheritance.
use super::*;
use rusqlite::Transaction;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
    effective: i64,
    updated: usize,
    withdrawn: usize,
    started: usize,
    protected: usize,
    decided: usize,
}

pub(super) fn at(db: &Connection, account: i64, peer: i64, time: i64) -> Result<(i64, Rule)> {
    let (revision, custom, defaults): (i64, Option<String>, Option<String>) = db.prepare_cached(
        "SELECT revision,rules,defaults FROM discovery_rules WHERE account=? AND peer=? AND effective<=?
         ORDER BY effective DESC,revision DESC LIMIT 1",
    )?.query_row([account,peer,time], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let global = defaults.map(Rule::decode).transpose()?.unwrap_or_default();
    let mut rule = custom
        .map(Rule::decode)
        .transpose()?
        .unwrap_or_else(|| global.clone());
    if rule.mode == "inherit" {
        rule.mode = global.mode;
    }
    Ok((revision, rule))
}

pub(super) fn save(
    tx: &Transaction<'_>,
    account: i64,
    peer: Option<i64>,
    recheck: bool,
) -> Result<Change> {
    // Messages have whole-second precision. Never reclassify an earlier message
    // from the save second; the next whole second is the inclusive boundary.
    let effective = tx.query_row("SELECT unixepoch()+1", [], |r| r.get(0))?;
    tx.execute("INSERT INTO discovery_rules SELECT d.account,d.peer,
        (SELECT max(revision)+1 FROM discovery_rules WHERE account=d.account AND peer=d.peer),?1,d.rules,f.rules
        FROM discovery_state d LEFT JOIN discovery_defaults f USING(account) WHERE d.account=?2
        AND (d.peer=?3 OR (?3 IS NULL AND (d.rules IS NULL OR json_extract(d.rules,'$.mode')='inherit')))",params![effective,account,peer])?;
    let mut change = Change {
        effective,
        ..Change::default()
    };
    if recheck {
        let peer = peer.ok_or(Error::StalePage)?;
        let (revision, rule) = at(tx, account, peer, effective)?;
        replan(tx, account, peer, revision, rule, &mut change)?;
    }
    Ok(change)
}

fn replan(
    tx: &Transaction<'_>,
    account: i64,
    peer: i64,
    revision: i64,
    rule: Rule,
    out: &mut Change,
) -> Result<()> {
    // Enumerate keys only. Do not materialize a group's full metadata in RAM or
    // update the table under a live cursor. The caller holds BEGIN IMMEDIATE.
    let ids = tx
        .prepare("SELECT cid FROM routing_authorized WHERE account=? AND peer=? ORDER BY cid")?
        .query_map([account, peer], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let (raw,source,directory,message,job,skip):(String,String,String,i64,Option<i64>,String)=tx.prepare_cached(
            "SELECT c.metadata,c.source,c.directory,c.message,t.rowid,CASE
             WHEN coalesce(z.action,'download') NOT IN ('download','reuse') THEN 'decided'
             WHEN t.started=1 OR t.state IN ('downloading','completed') OR EXISTS(
                SELECT 1 FROM discovery_events e JOIN discovery_activity a ON e.activity=a.id
                WHERE a.candidate=c.cid AND e.reason='transferring') THEN 'started'
             WHEN t.rowid IS NOT NULL AND (t.origin<>'subscription' OR t.account<>c.account OR t.peer<>c.peer
                OR t.message<>c.message OR t.media<>c.source OR t.root IS NOT c.workspace OR t.write_authorized<>1
                OR t.state NOT IN ('waiting','cooldown','failed','paused') OR t.receipt_path IS NOT NULL) THEN 'protected'
             WHEN t.rowid IS NULL AND EXISTS(SELECT 1 FROM dispatched_candidates WHERE candidate_id=c.cid) THEN 'protected'
             WHEN EXISTS(SELECT 1 FROM tasks x WHERE x.account=c.account AND x.peer=c.peer AND x.message=c.message AND x.media=c.source AND x.candidate_id IS NOT c.cid) THEN 'protected'
             ELSE '' END FROM routing_authorized c LEFT JOIN subscription_routes z ON z.candidate_id=c.cid
             LEFT JOIN tasks t ON t.candidate_id=c.cid WHERE c.cid=? AND c.account=? AND c.peer=?")?
            .query_row([id,account,peer],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))?;
        match skip.as_str() {
            "decided" => {
                out.decided += 1;
                continue;
            }
            "started" => {
                out.started += 1;
                continue;
            }
            "protected" => {
                out.protected += 1;
                continue;
            }
            _ => {}
        }
        let row: Value = serde_json::from_str(&raw).map_err(|_| Error::StalePage)?;
        if row["message_id"] != message || row["peer"] != peer.to_string() {
            return Err(Error::StalePage);
        }
        let chosen = rule.choose(&row);
        let changed = chosen.is_ok_and(|s| s != source || directory != rule.directory);
        if let Ok(new) = chosen {
            if new != source
                && tx
                    .prepare_cached(
                        "SELECT 1 FROM tasks WHERE account=? AND peer=? AND message=? AND media=?",
                    )?
                    .exists(params![account, peer, message, new])?
            {
                out.protected += 1;
                continue;
            }
            // Do not discard a user's pause, backoff deadline or a disk hold
            // when a different destination needs a brand new allocation.
            if changed && job.is_some() && tx.prepare_cached("SELECT 1 FROM tasks WHERE rowid=? AND (state<>'waiting' OR user_blocked OR space_blocked OR available>unixepoch())")?.exists([job])? {
                out.protected+=1;continue;
            }
        }
        if let Some(job) = job
            && (changed || chosen.is_err())
        {
            if tx.execute("UPDATE tasks SET state='cancelled',reason=?,candidate_id=NULL,write_authorized=0 WHERE rowid=? AND account=? AND peer=? AND candidate_id=? AND origin='subscription' AND started=0 AND state IN ('waiting','cooldown','failed','paused')",params![if changed{"规则重检，重新规划"}else{"规则重检不匹配"},job,account,peer,id])?!=1 {return Err(Error::StalePage)}
        }
        let (result, reason) = match chosen {
            Ok(new) => {
                // A route proof binds directory, source and revision. Never
                // carry it to a new plan or bypass the production router.
                if changed || job.is_none() {
                    tx.execute("DELETE FROM subscription_routes WHERE candidate_id=? AND action IN ('download','reuse')",[id])?;
                    tx.execute(
                        "DELETE FROM dispatched_candidates WHERE candidate_id=?",
                        [id],
                    )?;
                    tx.execute("UPDATE discovery_candidates SET directory=?,source=?,rule_revision=? WHERE rowid=?",params![rule.directory,new,revision,id])?;
                    if !tx
                        .prepare_cached("SELECT 1 FROM routing_authorized WHERE cid=?")?
                        .exists([id])?
                    {
                        return Err(Error::StalePage);
                    }
                }
                out.updated += 1;
                ("waiting", "rechecked")
            }
            Err(_) => {
                out.withdrawn += 1;
                ("withdrawn", "ruleChanged")
            }
        };
        tx.execute("INSERT INTO discovery_events(activity,result,reason,revision) SELECT id,?,?,? FROM discovery_activity WHERE candidate=?",params![result,reason,revision,id])?;
        if chosen.is_err()
            && tx.execute(
                "DELETE FROM discovery_candidates WHERE rowid=? AND account=? AND peer=?",
                [id, account, peer],
            )? != 1
        {
            return Err(Error::StalePage);
        }
    }
    Ok(())
}
