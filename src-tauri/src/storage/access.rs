//! Permission evidence is scoped to a login and a relationship, never to a title.
use super::{Connection, Error, OptionalExtension, Result, Store, TransactionBehavior, params};
use serde_json::{Value, json};

pub(crate) const SCHEMA: &str = "
CREATE TABLE access_checks(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, generation INTEGER NOT NULL,
 revision INTEGER NOT NULL, serial INTEGER NOT NULL, lease INTEGER NOT NULL,
 retry INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(account,peer), FOREIGN KEY(account,peer) REFERENCES tracked_groups(account,peer)
) STRICT;";

// Append after queue::ORIGIN_SCHEMA and routing::SCHEMA. Never re-authorize
// an existing task on migration: repair stale revocations, then wait for an
// explicit successful access check before releasing any permission pause.
pub(crate) const QUEUE_SCHEMA: &str = "
CREATE TRIGGER subscription_revoke_paused AFTER UPDATE OF enabled,revision ON tracking_grants
 WHEN NEW.enabled=0 OR OLD.revision<>NEW.revision BEGIN
 UPDATE tasks SET write_authorized=0,
 reason=CASE WHEN reason='群组访问暂停' THEN '订阅授权已撤销' ELSE reason END
 WHERE origin='subscription' AND account=NEW.account AND peer=NEW.peer AND state='paused'; END;
UPDATE tasks SET write_authorized=0,
 reason=CASE WHEN reason='群组访问暂停' THEN '订阅授权已撤销' ELSE reason END
 WHERE origin='subscription' AND state='paused' AND NOT EXISTS(
 SELECT 1 FROM tracking_grants g JOIN discovery_candidates c USING(account,peer)
 JOIN tracked_groups t USING(account,peer)
 WHERE g.account=tasks.account AND g.peer=tasks.peer AND c.rowid=tasks.candidate_id
 AND g.enabled=1 AND g.revision=c.grant_revision AND t.removed_at IS NULL);
CREATE TRIGGER subscription_pause_after_loss AFTER UPDATE OF pause_head ON discovery_state
 WHEN NEW.pause_head IS NOT NULL BEGIN
 UPDATE tasks SET reason='订阅暂停' WHERE origin='subscription' AND account=NEW.account
 AND peer=NEW.peer AND state='paused' AND reason='群组访问暂停' AND write_authorized=1; END;";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Evidence {
    Allowed,
    Lost,
    Unavailable,
}
#[derive(Clone, Copy, Debug)]
pub(crate) struct Check {
    pub account: i64,
    pub peer: i64,
    generation: i64,
    revision: i64,
    serial: i64,
    active: bool,
}
pub(crate) enum Start {
    Probe(Check),
    Stop(Value),
    Untracked,
}

fn current(c: &Connection, account: i64, peer: i64) -> Result<Option<(i64, i64, String)>> {
    let generation:i64=c.query_row("SELECT generation FROM login_generation WHERE (SELECT count(*) FROM active_accounts)=1 AND EXISTS(SELECT 1 FROM active_accounts WHERE id=?)",[account],|r|r.get(0)).optional()?.ok_or(Error::WrongAccount)?;
    Ok(c.query_row(
        "SELECT revision,permission FROM tracked_groups WHERE account=? AND peer=?",
        [account, peer],
        |r| Ok((generation, r.get(0)?, r.get(1)?)),
    )
    .optional()?)
}
fn cooling(c: &Connection, account: i64) -> Result<bool> {
    Ok(
        c.prepare("SELECT 1 FROM platform_wait WHERE account=? AND until_time>unixepoch()")?
            .exists([account])?,
    )
}
fn view(permission: &str, revision: i64, status: &str) -> Value {
    json!({"permission":permission,"revision":revision,"status":status})
}
/// Shared by network preflight and by queue transactions. This is not a grant:
/// callers must still enforce origin, tracking/visit, pauses and directory scope.
pub(crate) fn guard(c: &Connection, account: i64, peer: i64) -> Result<()> {
    if cooling(c, account)? {
        return Err(Error::StalePage);
    }
    if let Some((generation, revision, permission)) = current(c, account, peer)? {
        if permission!="allowed" || c.prepare("SELECT 1 FROM access_checks WHERE account=? AND peer=? AND generation=? AND revision=? AND retry>unixepoch()")?.exists([account,peer,generation,revision])? {return Err(Error::StalePage)}
    }
    Ok(())
}
impl Store {
    /// Background callers cannot re-authorize a blocked relationship. A short lease
    /// coalesces concurrent checks across connections and expires after a crash.
    pub(crate) fn access_start(
        &self,
        account: i64,
        peer: i64,
        expected: Option<(i64, i64)>,
    ) -> Result<Start> {
        self.call(move |c| {
            let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some((generation,revision,permission))=current(&tx,account,peer)? else {
                return if expected.is_none() {Ok(Start::Untracked)} else {Err(Error::StalePage)};
            };
            if expected.is_some_and(|e|e!=(generation,revision)) || (expected.is_none() && permission!="allowed") {return Err(Error::StalePage)}
            if cooling(&tx,account)? {return Ok(Start::Stop(view(&permission,revision,"cooling")))}
            let (busy,retry)=tx.query_row("SELECT lease>unixepoch(),retry>unixepoch() FROM access_checks WHERE account=? AND peer=? AND generation=? AND revision=?",[account,peer,generation,revision],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,bool>(1)?))).optional()?.unwrap_or_default();
            if busy || retry {return Ok(Start::Stop(view(&permission,revision,if busy {"busy"} else {"unavailable"})))}
            let serial=tx.query_row("INSERT INTO access_checks(account,peer,generation,revision,serial,lease) VALUES(?,?,?,?,1,unixepoch()+150)
                ON CONFLICT(account,peer) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,
                serial=serial+1,lease=excluded.lease,retry=0,failures=CASE WHEN generation=excluded.generation AND revision=excluded.revision THEN failures ELSE 0 END RETURNING serial",
                [account,peer,generation,revision],|r|r.get(0))?;
            tx.commit()?;
            Ok(Start::Probe(Check{account,peer,generation,revision,serial,active:expected.is_some()}))
        })
    }
    // The legacy scanner has no foreground visit capability.
    pub(crate) fn scan_access_guard(&self, account: i64, peer: i64) -> Result<()> {
        self.call(move |c| {
            let tx = c.transaction()?;
            guard(&tx, account, peer)?;
            if tx.prepare("SELECT 1 FROM tracked_groups WHERE account=? AND peer=? AND removed_at IS NOT NULL")?.exists([account, peer])? {
                return Err(Error::StalePage);
            }
            Ok(())
        })
    }
    /// Diagnostic only. Never grants access: a new request must pass all normal guards.
    pub(crate) fn cover_failure(
        &self,
        account: i64,
        peer: i64,
        error: &'static str,
    ) -> &'static str {
        self.call(move |c| {
            if cooling(c, account)? { return Ok("平台等待尚未结束"); }
            let Some((generation, revision, permission)) = current(c, account, peer)? else { return Ok(error) };
            if permission != "allowed" { return Ok("无权限或会话不可访问"); }
            let wait = c.query_row(
                "SELECT retry-unixepoch() FROM access_checks WHERE account=? AND peer=? AND generation=? AND revision=?",
                [account,peer,generation,revision], |r|r.get::<_,i64>(0),
            ).optional()?.unwrap_or(0);
            Ok(match wait {
                1..=5 => "群组核验暂缓5秒",
                6..=10 => "群组核验暂缓10秒",
                11.. => "群组核验暂缓",
                _ => error,
            })
        }).unwrap_or(error)
    }
    pub(crate) fn access_guard(&self, account: i64, peer: i64) -> Result<()> {
        self.call(move |c| {
            let tx = c.transaction()?;
            guard(&tx, account, peer)
        })
    }
}
impl Check {
    fn validate(self, c: &Connection) -> Result<String> {
        let Self {
            account,
            peer,
            generation,
            revision,
            serial,
            ..
        } = self;
        let (g, r, p) = current(c, account, peer)?.ok_or(Error::StalePage)?;
        if (g,r)!=(generation,revision) || !c.prepare("SELECT 1 FROM access_checks WHERE account=? AND peer=? AND generation=? AND revision=? AND serial=? AND lease>unixepoch()")?.exists([account,peer,g,r,serial])? {return Err(Error::StalePage)}
        Ok(p)
    }
    pub(crate) fn live(self, db: &Store) -> Result<()> {
        db.call(move |c| {
            self.validate(c)?;
            if cooling(c, self.account)? {
                return Err(Error::StalePage);
            }
            Ok(())
        })
    }
    pub(crate) fn finish(self, db: &Store, evidence: Evidence) -> Result<Value> {
        db.call(move |c| {
            let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let old=self.validate(&tx)?;
            let Self{account,peer,revision,..}=self;
            let wait=cooling(&tx,account)?;
            // A concurrent account-wide wait cannot count as a successful recheck.
            let evidence=if wait && evidence==Evidence::Allowed {Evidence::Unavailable} else {evidence};
            let permission=match evidence {
                Evidence::Allowed=>"allowed",
                Evidence::Lost=>"lost", Evidence::Unavailable=>old.as_str(),
            };
            let changed=old!=permission;
            let next=revision.checked_add(i64::from(changed)).ok_or(Error::StalePage)?;
            if changed {
                tx.execute("UPDATE tracked_groups SET permission=?,revision=? WHERE account=? AND peer=?",params![permission,next,account,peer])?;
                tx.execute("UPDATE catalog_groups SET revision=revision+1 WHERE account=? AND peer=?",[account,peer])?;
                tx.execute("UPDATE tracking_prepare SET revision=? WHERE account=? AND peer=? AND revision=?",[next,account,peer,revision])?;
                // A foreground visit may lose and regain access while still removed.
                // Carry only this open interruption forward; never reset its floor.
                tx.execute("UPDATE tracking_interruptions SET relation=? WHERE account=? AND peer=? AND relation=? AND restored_at IS NULL",[next,account,peer,revision])?;
            }
            let transient=evidence==Evidence::Unavailable && !wait;
            tx.execute("UPDATE access_checks SET lease=0,revision=?1,
                retry=CASE WHEN ?2 THEN unixepoch()+(5 << min(failures,6)) ELSE 0 END,
                failures=CASE WHEN ?2 THEN min(failures+1,6) ELSE 0 END WHERE account=?3 AND peer=?4",params![next,transient,account,peer])?;
            if self.active && evidence == Evidence::Allowed {
                Store::release_access_pause(&tx, account, peer)?;
            }
            tx.commit()?;
            Ok(view(permission,next,if wait {"cooling"} else if transient {"unavailable"} else {"verified"}))
        })
    }
}
