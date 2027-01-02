use super::*;

pub(crate) const ORIGIN_SCHEMA: &str = "
ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'legacy' CHECK(origin IN ('legacy','manual','history','bot','subscription'));
ALTER TABLE tasks ADD COLUMN candidate_id INTEGER;
ALTER TABLE tasks ADD COLUMN started INTEGER NOT NULL DEFAULT 0 CHECK(started IN (0,1));
ALTER TABLE tasks ADD COLUMN resume_space INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX task_candidate ON tasks(candidate_id) WHERE candidate_id IS NOT NULL;
CREATE TABLE dispatched_candidates(candidate_id INTEGER PRIMARY KEY,created INTEGER NOT NULL DEFAULT (unixepoch())) STRICT;
CREATE VIEW valid_candidates AS SELECT c.cid,c.account,c.peer,c.message,c.source,c.workspace AS root
 FROM routing_authorized c JOIN subscription_routes z ON z.candidate_id=c.cid
 AND z.action IN ('download','reuse') AND z.account=c.account AND z.peer=c.peer
 AND z.grant_revision=c.grant_revision AND z.version=c.version AND z.source=c.source AND z.message=c.message;
CREATE TRIGGER queue_forget AFTER DELETE ON discovery_candidates BEGIN
 DELETE FROM dispatched_candidates WHERE candidate_id=OLD.rowid;
 UPDATE tasks SET candidate_id=NULL WHERE candidate_id=OLD.rowid; END;
CREATE TRIGGER subscription_disabled AFTER UPDATE OF enabled,revision ON tracking_grants
 WHEN NEW.enabled=0 OR OLD.revision<>NEW.revision BEGIN
 UPDATE tasks SET state='paused',reason='订阅授权已撤销',write_authorized=0 WHERE origin='subscription' AND account=NEW.account AND peer=NEW.peer
 AND (state IN ('waiting','cooldown') OR (state='downloading' AND started=0)); END;
CREATE TRIGGER subscription_restricted AFTER UPDATE OF permission,removed_at ON tracked_groups
 WHEN NEW.permission<>'allowed' OR NEW.removed_at IS NOT NULL BEGIN
 UPDATE tasks SET state='paused',reason='群组访问暂停' WHERE origin='subscription' AND account=NEW.account AND peer=NEW.peer
 AND (state IN ('waiting','cooldown') OR (state='downloading' AND started=0)); END;
CREATE TRIGGER subscription_paused AFTER UPDATE OF pause_head ON discovery_state WHEN NEW.pause_head IS NOT NULL BEGIN
 UPDATE tasks SET state='paused',reason='订阅暂停' WHERE origin='subscription' AND account=NEW.account AND peer=NEW.peer
 AND (state IN ('waiting','cooldown') OR (state='downloading' AND started=0)); END;";

impl Store {
    /// Called inside the successful foreground check, after clearing retry.
    /// valid_candidates includes the live grant, subscription pause, roots,
    /// source version, account, tracking, cooldown and retry fences.
    pub(crate) fn release_access_pause(
        tx: &rusqlite::Transaction<'_>,
        account: i64,
        peer: i64,
    ) -> Result<()> {
        tx.execute(
            "UPDATE tasks SET reason=NULL,
             state=CASE WHEN available>unixepoch() THEN 'cooldown' ELSE 'waiting' END
             WHERE account=? AND peer=? AND origin='subscription' AND state='paused'
             AND reason='群组访问暂停' AND write_authorized=1 AND user_blocked=0
             AND space_blocked=0 AND relative IS NOT NULL
             AND EXISTS(SELECT 1 FROM valid_candidates c WHERE c.cid=tasks.candidate_id
               AND c.account=tasks.account AND c.peer=tasks.peer AND c.root=tasks.root
               AND c.message=tasks.message AND c.source=tasks.media)",
            [account, peer],
        )?;
        Ok(())
    }

    /// A claim is not a transfer. Recheck the exact source and grant after
    /// remote validation and disk probing, before authorizing engine I/O.
    pub(crate) fn start_transfer(&self, job: &Job) -> Result<bool> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move |db| Ok(db.execute("UPDATE tasks SET started=1,resume_space=0 WHERE account=? AND rowid=? AND attempt=?
            AND state='downloading' AND write_authorized=1 AND user_blocked=0 AND space_blocked=0
            AND account IN (SELECT id FROM active_accounts)
            AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch())
            AND (origin<>'subscription' OR EXISTS(SELECT 1 FROM valid_candidates c WHERE c.cid=tasks.candidate_id AND c.account=tasks.account AND c.peer=tasks.peer AND c.root=tasks.root AND c.message=tasks.message AND c.source=tasks.media))",params![account,id,attempt])?==1))
    }
}
