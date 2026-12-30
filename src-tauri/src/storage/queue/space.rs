use super::*;
use crate::storage::volume::LOW;

impl Store {
    pub(crate) fn pause_space(&self, job: &Job, offset: u64) -> Result<bool> {
        let (id, user, attempt) = (job.id, job.account, job.attempt);
        let offset = i64::try_from(offset).map_err(|_| Error::StalePage)?;
        self.call(move|db| Ok(db.execute("UPDATE tasks SET state='paused',reason=?,space_blocked=1,space_offset=max(space_offset,?)
            WHERE rowid=? AND account=? AND attempt=? AND state='downloading' AND write_authorized=1 AND bytes>=?",
            params![LOW,offset,id,user,attempt,offset])?==1))
    }
    pub(crate) fn space_candidates(&self, user: i64, root: String) -> Result<Vec<Job>> {
        self.call(move|db| {
            let mut q=db.prepare("SELECT rowid,attempt,relative,bytes FROM tasks WHERE account=? AND root=? AND state='paused'
                AND space_blocked=1 AND reason=? AND user_blocked=0 AND write_authorized=1 AND available<=unixepoch()
                AND account IN (SELECT id FROM active_accounts)
            AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=tasks.account AND g.peer=tasks.peer
                           AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
                AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch())")?;
            let rows=q.query_map(params![user,root,LOW],|r|Ok(Job{id:r.get(0)?,account:user,attempt:r.get(1)?,row:json!({"path":r.get::<_,String>(2)?,"size":r.get::<_,i64>(3)?})}))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
    // A stale free-space observation cannot restore a cancelled/requeued job,
    // a newer lease, an inactive account or a task paused during the probe.
    pub(crate) fn clear_space(&self, job: Job, root: String) -> Result<bool> {
        self.call(move|db| Ok(db.execute("UPDATE tasks SET state='waiting',reason=NULL,space_blocked=0,resume_space=1
            WHERE (origin<>'subscription' OR EXISTS(SELECT 1 FROM valid_candidates c WHERE c.cid=tasks.candidate_id AND c.account=tasks.account AND c.root=tasks.root)) AND account=? AND rowid=? AND root=? AND attempt=? AND state='paused' AND space_blocked=1
            AND reason=? AND user_blocked=0 AND write_authorized=1 AND available<=unixepoch()
            AND account IN (SELECT id FROM active_accounts)
            AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=tasks.account AND g.peer=tasks.peer
                           AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
            AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch())",
            params![job.account,job.id,root,job.attempt,LOW])?==1))
    }
}
