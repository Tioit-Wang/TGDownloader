//! Removal and opt-in share manage's IMMEDIATE transaction. Browsing must never
//! move these boundaries, including while a foreground visit is open.
use super::*;

pub(crate) const SCHEMA: &str = "
CREATE TABLE tracking_interruptions(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, relation INTEGER NOT NULL,
 revoked INTEGER NOT NULL, removed_at INTEGER NOT NULL, watermark INTEGER NOT NULL,
 floor INTEGER NOT NULL CHECK(floor>=watermark),
 restored_at INTEGER, subscription INTEGER, catch_up INTEGER,
 PRIMARY KEY(account,peer,relation),
 FOREIGN KEY(account,peer) REFERENCES tracking_grant_scope(account,peer)
) STRICT;
-- Never treat an edit of an old resource discovered during catch-up as a
-- publication. Normal future replacement opt-in remains independent.
CREATE TRIGGER tracking_restore_edit BEFORE INSERT ON discovery_candidates
WHEN NEW.event IS NOT NULL AND EXISTS(
 SELECT 1 FROM tracking_interruptions i WHERE i.account=NEW.account AND i.peer=NEW.peer
 AND i.revoked+1=NEW.grant_revision AND i.catch_up=1
 AND json_extract(NEW.metadata,'$.edit_date')<i.restored_at)
BEGIN SELECT RAISE(IGNORE); END;";

pub(super) fn freeze(db: &Connection, account: i64, peer: i64) -> Result<()> {
    // A partially scanned descending page already committed candidates up to
    // ceiling. Its unfinished *older* gap is not part of this interruption.
    db.execute(
        "UPDATE tracking_grants SET enabled=0,revision=revision+1
         WHERE account=? AND peer=? AND enabled=1",
        [account, peer],
    )?;
    db.execute(
        "INSERT INTO tracking_interruptions(account,peer,relation,revoked,removed_at,watermark,floor)
         SELECT account,peer,t.revision,g.revision,t.removed_at,d.watermark,
                max(d.watermark,coalesce(d.ceiling,0),coalesce(d.pause_head,0),s.baseline)
         FROM tracked_groups t JOIN tracking_grants g USING(account,peer)
         JOIN discovery_state d USING(account,peer) JOIN tracking_grant_scope s USING(account,peer)
         WHERE account=? AND peer=?",
        [account, peer],
    )?;
    db.execute(
        "DELETE FROM catalog_replacement_policy WHERE scope IN
         (SELECT id FROM catalog_groups WHERE account=? AND peer=?)",
        [account, peer],
    )?;
    Ok(())
}

/// Called before clearing removed_at. No caller-supplied cursor, time or rules.
pub(super) fn reopen(
    db: &Connection,
    account: i64,
    peer: i64,
    catch_up: Option<bool>,
    head: Option<i32>,
) -> Result<()> {
    let changed = db.execute(
        "UPDATE tracking_interruptions SET restored_at=unixepoch(),subscription=?3,catch_up=?4
         WHERE account=?1 AND peer=?2 AND restored_at IS NULL AND relation=(
           SELECT revision FROM tracked_groups WHERE account=?1 AND peer=?2)",
        params![account, peer, catch_up.is_some(), catch_up.unwrap_or(false)],
    )?;
    let Some(catch_up) = catch_up else {
        return Ok(());
    };
    if changed != 1 {
        return Err(Error::StalePage);
    }
    let (floor, removed, revoked): (i32, i64, i64) = db.query_row(
        "SELECT i.floor,max(i.removed_at,s.activated_at),i.revoked
         FROM tracking_interruptions i JOIN tracked_groups t USING(account,peer)
         JOIN tracking_grants g USING(account,peer) JOIN tracking_grant_scope s USING(account,peer)
         JOIN catalog_roots r USING(account) WHERE account=? AND peer=? AND i.relation=t.revision
         AND i.removed_at=t.removed_at AND i.revoked=g.revision AND g.enabled=0 AND r.root=s.root
         AND i.restored_at>=i.removed_at AND NOT EXISTS(
           SELECT 1 FROM platform_wait WHERE account=i.account AND until_time>unixepoch())",
        [account, peer],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let baseline = if catch_up {
        floor
    } else {
        head.filter(|n| *n >= floor).ok_or(Error::StalePage)?
    };
    db.execute(
        "UPDATE tracking_grants SET enabled=1,revision=revision+1 WHERE account=? AND peer=?",
        [account, peer],
    )?;
    db.execute(
        "UPDATE tracking_grant_scope SET baseline=?,activated_at=CASE WHEN ? THEN ? ELSE unixepoch() END
         WHERE account=? AND peer=?", params![baseline,catch_up,removed,account,peer],
    )?;
    // Keep rules (including NULL inheritance), index pause and user pause. A
    // later explicit resume-skip must start no earlier than this baseline.
    if db.execute(
        "UPDATE discovery_state SET grant_revision=?,revision=revision+1,watermark=?,
         cursor=NULL,ceiling=NULL,last_event=(SELECT coalesce(max(id),0) FROM catalog_replacements),
         pause_head=max(pause_head,?) WHERE account=? AND peer=?",
        params![revoked + 1, baseline, baseline, account, peer],
    )? != 1
    {
        return Err(Error::StalePage);
    }
    db.execute(
        "INSERT OR REPLACE INTO catalog_replacement_policy
         SELECT c.id,d.last_event FROM catalog_groups c JOIN discovery_state d USING(account,peer)
         JOIN tracking_grant_scope s USING(account,peer) WHERE account=? AND peer=? AND s.replacement=1",
        [account,peer],
    )?;
    Ok(())
}
