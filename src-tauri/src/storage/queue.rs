//! Dispatch is serialized by Store. Every completion must match the attempt
//! that acquired the row; pausing/cancelling invalidates that lease.
use super::{Error, Result, Store};
mod backoff;
mod paths;
pub(crate) use paths::{allocated_path, occupied};
mod authorization;
mod space;
pub(super) use authorization::ORIGIN_SCHEMA;
pub use backoff::Backoff;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
#[cfg(test)]
mod path_tests;

pub(crate) const PATH_SCHEMA: &str = "
    ALTER TABLE tasks ADD COLUMN path_slot INTEGER CHECK(path_slot BETWEEN 0 AND 255);
    CREATE INDEX task_destinations ON tasks(root COLLATE NOCASE,relative COLLATE NOCASE);";

#[derive(Debug, Clone)]
pub struct Job {
    pub id: i64,
    pub account: i64,
    pub attempt: i64,
    pub row: Value,
}
#[derive(Clone, Copy)]
pub enum Control {
    Pause,
    Resume,
    Cancel,
    Retry,
    Raise,
}
pub enum Stop {
    Failed(String),
    Skipped(String),
    Cooldown(i64),
    Paused(String),
}

impl Store {
    /// A preview has already been checked by the Rust media resolver. Never
    /// accept these rows from a WebView or deserialize an arbitrary path.
    pub fn enqueue(&self, account: i64, root: String, rows: Vec<Value>) -> Result<usize> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let inserted = Self::insert_rows(&tx, account, &root, rows)?;
            tx.commit()?;
            Ok(inserted)
        })
    }
    pub(super) fn insert_rows(
        tx: &rusqlite::Transaction<'_>,
        account: i64,
        root: &str,
        rows: Vec<Value>,
    ) -> Result<usize> {
        Self::insert_from(tx, account, root, rows, "manual", None)
    }
    pub(crate) fn insert_from(
        tx: &rusqlite::Transaction<'_>,
        account: i64,
        root: &str,
        rows: Vec<Value>,
        origin: &str,
        candidate: Option<i64>,
    ) -> Result<usize> {
        if (origin == "subscription") != candidate.is_some() {
            return Err(Error::StalePage);
        }
        let mut inserted = 0;
        for row in rows {
            let peer = row["peer"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .ok_or(Error::StalePage)?;
            let (relative, slot) = paths::allocate(tx, account, root, &row)?;
            // Hidden tombstones (cancelled/removed) never block a new request.
            // `attempt` is deliberately preserved so a late engine lease can
            // never complete a re-enqueued row that reuses the same rowid.
            let title = row["title"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 1024);
            let poster = row["poster"]
                .as_str()
                .filter(|s| s.starts_with("/9j/") && s.len() <= 12288);
            inserted+=tx.execute("INSERT INTO tasks(account,peer,message,media,bytes,root,relative,layout,path_slot,write_authorized,origin,candidate_id,source_title,source_poster)
                  VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?) ON CONFLICT(account,peer,message,media) DO UPDATE SET
                  source_title=excluded.source_title,source_poster=excluded.source_poster,
                  origin=excluded.origin,candidate_id=excluded.candidate_id,started=0,dedup_mark=0,resume_space=0,
                  bytes=excluded.bytes,root=excluded.root,relative=excluded.relative,layout=excluded.layout,path_slot=excluded.path_slot,
                  write_authorized=1,space_blocked=0,user_blocked=0,space_offset=0,state='waiting',reason=NULL,available=0,priority=0,network_failures=0,failed_at=NULL,
                  receipt_path=NULL,receipt_copy=NULL,duration_ms=NULL,favorite=0
                  WHERE (excluded.origin<>'subscription' AND ((tasks.root IS NULL AND tasks.state='waiting') OR tasks.state IN ('cancelled','removed','skipped')))
                  OR (excluded.origin='subscription' AND tasks.origin='subscription' AND tasks.state='cancelled'
                      AND tasks.started=0 AND tasks.candidate_id IS NULL AND tasks.write_authorized=0
                      AND tasks.user_blocked=0 AND tasks.space_blocked=0 AND tasks.receipt_path IS NULL
                      AND tasks.receipt_copy IS NULL AND tasks.root=excluded.root AND tasks.reason='规则重检，重新规划'
                      AND EXISTS(SELECT 1 FROM valid_candidates c WHERE c.cid=excluded.candidate_id
                          AND c.account=tasks.account AND c.peer=tasks.peer AND c.message=tasks.message
                          AND c.source=tasks.media AND c.root=tasks.root))",
                  params![account,peer,row["message_id"].as_i64(),row["media_id"].as_str(),row["size"].as_i64(),root,relative,row["layout"].as_str().unwrap_or("{group}/{file}"),slot,origin,candidate,title,poster])?;
        }
        Ok(inserted)
    }
    /// Only call while holding the exclusive engine profile lock, before dispatch.
    pub(crate) fn defer(&self, job: &Job) -> Result<()> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|{db.execute("UPDATE tasks SET state='waiting' WHERE account=? AND rowid=? AND attempt=? AND state='downloading'",params![account,id,attempt])?;Ok(())})
    }
    pub fn recover_queue(&self, account: i64) -> Result<usize> {
        self.call(move|db|Ok(db.execute("UPDATE tasks SET state='paused',reason='上次下载中断，继续时重新校验文件' WHERE account=? AND state='downloading'",[account])?))
    }
    pub(crate) fn remaining_wait(&self, account: i64) -> Result<i64> {
        self.call(move |db| {
            Ok(db.query_row(
                "SELECT max(0,coalesce(max(until_time)-unixepoch(),0)) FROM platform_wait WHERE account=?",
                [account], |r| r.get(0),
            )?)
        })
    }
    pub fn cooling(&self, account: i64) -> Result<bool> {
        self.call(move|db|Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM platform_wait WHERE account=? AND until_time>unixepoch())",[account],|r|r.get(0))?))
    }
    pub fn scan_wait(&self, account: i64, seconds: u32) -> Result<()> {
        self.call(move|db|{db.execute("INSERT INTO platform_wait VALUES(?,unixepoch()+?+1) ON CONFLICT(account) DO UPDATE SET until_time=max(until_time,excluded.until_time)",params![account,seconds])?;Ok(())})
    }
    pub fn platform_wait(&self, job: &Job, seconds: u32) -> Result<()> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // A late response still throttles the account. Only the matching lease
            // may change a task, including after cancellation and re-enqueue.
            let until:i64=tx.query_row("INSERT INTO platform_wait VALUES(?,unixepoch()+?+1) ON CONFLICT(account) DO UPDATE SET until_time=max(until_time,excluded.until_time) RETURNING until_time",params![account,seconds],|r|r.get(0))?;
            tx.execute("UPDATE tasks SET state='cooldown',reason='平台等待',available=? WHERE account=? AND rowid=? AND attempt=? AND state='downloading'",params![until,account,id,attempt])?;
            tx.commit()?;Ok(())
        })
    }
    pub fn claim_next(&self, account: i64, root: String) -> Result<Option<Job>> {
        self.claim_scoped(account, root, false)
    }
    pub(crate) fn claim_scoped(
        &self,
        account: i64,
        root: String,
        automatic: bool,
    ) -> Result<Option<Job>> {
        self.claim_permitted(account, root, automatic, true)
    }
    pub(crate) fn claim_permitted(
        &self,
        account: i64,
        root: String,
        automatic: bool,
        subscriptions: bool,
    ) -> Result<Option<Job>> {
        self.call(move|db|{
            let job=db.query_row("UPDATE tasks SET state='downloading',started=0,attempt=attempt+1,reason=NULL,available=0
                WHERE rowid=(SELECT rowid FROM tasks WHERE account=? AND root=? AND relative IS NOT NULL
                AND state IN ('waiting','cooldown') AND available<=unixepoch()
                AND write_authorized=1 AND user_blocked=0 AND space_blocked=0 AND account IN (SELECT id FROM active_accounts)
                AND NOT EXISTS(SELECT 1 FROM tracked_groups g WHERE g.account=tasks.account AND g.peer=tasks.peer
                               AND (g.removed_at IS NOT NULL OR g.permission<>'allowed'))
                AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch())
                AND (NOT ?3 OR origin<>'legacy' OR resume_space=1)
                AND (?4 OR origin<>'subscription')
                AND (origin<>'subscription' OR EXISTS(SELECT 1 FROM valid_candidates c WHERE c.cid=tasks.candidate_id AND c.account=tasks.account AND c.peer=tasks.peer AND c.root=tasks.root AND c.message=tasks.message AND c.source=tasks.media))
                ORDER BY origin='subscription',priority DESC,rowid LIMIT 1)
                RETURNING rowid,attempt,peer,message,media,bytes,relative,layout,path_slot,origin",params![account,root,automatic,subscriptions],|r|{
                    // Neither field is copied from the preview. NULL identifies a pre-migration task.
                    Ok(Job{id:r.get(0)?,account,attempt:r.get(1)?,row:json!({"subscription":r.get::<_,String>(9)?=="subscription","peer":r.get::<_,i64>(2)?.to_string(),"message_id":r.get::<_,i64>(3)?,"media_id":r.get::<_,String>(4)?,"size":r.get::<_,i64>(5)?,"path":r.get::<_,String>(6)?,"layout":r.get::<_,String>(7)?,"path_account":account,"path_slot":r.get::<_,Option<u8>>(8)?})})
                }).optional()?;
            Ok(job)
        })
    }
    pub fn control(&self, account: i64, id: i64, action: Control) -> Result<bool> {
        Ok(self.apply_controls(account, None, vec![id], action)? == 1)
    }
    pub fn control_many(
        &self,
        account: i64,
        root: String,
        ids: Vec<i64>,
        action: Control,
    ) -> Result<usize> {
        self.apply_controls(account, Some(root), ids, action)
    }
    fn apply_controls(
        &self,
        account: i64,
        root: Option<String>,
        mut ids: Vec<i64>,
        action: Control,
    ) -> Result<usize> {
        ids.sort_unstable();
        ids.dedup();
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut changed = 0;
            for batch in ids.chunks(1000) {
                changed += Self::control_tx(&tx, account, root.as_deref(), batch.to_vec(), action)?;
            }
            tx.commit()?;
            Ok(changed)
        })
    }
    pub(super) fn control_tx(
        tx: &rusqlite::Transaction<'_>,
        account: i64,
        root: Option<&str>,
        ids: Vec<i64>,
        action: Control,
    ) -> Result<usize> {
        let statement = match action {
            Control::Pause => {
                "UPDATE tasks SET state='paused',reason='用户暂停',user_blocked=1 WHERE account=? AND rowid=? AND (state IN ('waiting','downloading','cooldown') OR (state='paused' AND space_blocked=1 AND user_blocked=0))"
            }
            Control::Resume => {
                "UPDATE tasks SET user_blocked=0,resume_space=1,state=CASE WHEN space_blocked=1 THEN 'paused' WHEN available>unixepoch() THEN 'cooldown' ELSE 'waiting' END,reason=CASE WHEN space_blocked=1 THEN '磁盘空间不足，已暂停写入' END WHERE account=? AND rowid=? AND state='paused' AND write_authorized=1"
            }
            Control::Retry => {
                "UPDATE tasks SET state='waiting',reason=NULL,resume_space=1,network_failures=0 WHERE account=? AND rowid=? AND state IN ('failed','skipped') AND reason IS NOT '远端已删除'"
            }
            Control::Cancel => {
                "UPDATE tasks SET state='cancelled' WHERE account=? AND rowid=? AND state IN ('waiting','downloading','paused','cooldown','failed','skipped')"
            }
            Control::Raise => {
                "UPDATE tasks SET priority=priority+1 WHERE account=? AND rowid=? AND state IN ('waiting','paused','cooldown')"
            }
        };
        let mut changed = 0;
        {
            let mut update = tx.prepare(&format!("{statement} AND (?3 IS NULL OR root=?3)"))?;
            for id in ids {
                changed += update.execute(params![account, id, root])?;
            }
        }
        Ok(changed)
    }
    pub fn stop_job(&self, job: Job, stop: Stop) -> Result<bool> {
        self.call(move|db|{
            let (state,reason,until)=match stop{
                Stop::Failed(e)=>("failed",e,0),Stop::Skipped(e)=>("skipped",e,0),
                Stop::Paused(e)=>("paused",e,0),Stop::Cooldown(t)=>("cooldown","平台等待".into(),t),
            };
            Ok(db.execute("UPDATE tasks SET state=?,reason=?,available=? WHERE account=? AND rowid=? AND attempt=? AND state='downloading'",params![state,reason,until,job.account,job.id,job.attempt])?==1)
        })
    }
    pub fn active(&self, job: &Job) -> Result<bool> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE account=? AND rowid=? AND attempt=? AND state='downloading' AND write_authorized=1 AND account IN (SELECT id FROM active_accounts))",params![account,id,attempt],|r|r.get(0))?))
    }
    pub fn complete_job(&self, job: Job, receipt: Value) -> Result<bool> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let _sharing = super::sharing::verify_reuse(&tx, &job, &receipt)?;
            // Match the immutable destination and source as well as the lease.
            // A verified reuse receipt may refer to a different file; it must
            // never change which task or allocated destination it completes.
            let won=tx.execute("UPDATE tasks SET state='completed',receipt_path=?
                WHERE account=? AND rowid=? AND attempt=? AND state='downloading' AND write_authorized=1 AND bytes=?
                  AND peer=? AND message=? AND media=? AND relative=? AND layout=? AND path_slot IS ?",
                params![receipt["file"].as_str(),job.account,job.id,job.attempt,receipt["bytes"].as_i64(),
                    job.row["peer"].as_str(),job.row["message_id"].as_i64(),job.row["media_id"].as_str(),
                    job.row["path"].as_str(),job.row["layout"].as_str(),job.row["path_slot"].as_i64()])?;
            if won==0{return Ok(false)}
            tx.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms)
                SELECT account,CAST(peer AS TEXT),message,media,?,bytes,?,?,? FROM tasks WHERE rowid=? AND account=?
                ON CONFLICT(account,peer,message,media,path) DO UPDATE SET digest=excluded.digest,bytes=excluded.bytes,reused=excluded.reused,elapsed_ms=excluded.elapsed_ms,finished=unixepoch()",
                params![receipt["file"].as_str(),receipt["sha256"].as_str(),receipt["reused"].as_i64(),receipt["ms"].as_i64(),job.id,job.account])?;
            tx.execute("UPDATE tasks AS t SET receipt_copy=(SELECT json_array(path,digest,reused,elapsed_ms,finished) FROM receipts WHERE account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND path=t.receipt_path) WHERE rowid=?",[job.id])?;
            if receipt["owns_file"]==true {
                tx.execute("INSERT OR REPLACE INTO file_owners SELECT account,?,?,CAST(peer AS TEXT),message,media,relative FROM tasks WHERE rowid=? AND account=?",params![receipt["file"].as_str(),receipt["sha256"].as_str(),job.id,job.account])?;
            }
            tx.commit()?;Ok(true)
        })
    }
    pub fn queue_rows(&self, account: i64, root: String) -> Result<Vec<Value>> {
        self.download_rows(account, root, Vec::new())
    }
    pub(crate) fn download_rows(
        &self,
        account: i64,
        root: String,
        known_posters: Vec<i64>,
    ) -> Result<Vec<Value>> {
        self.call(move|db|{
            let known = serde_json::to_string(&known_posters).map_err(|_| Error::StalePage)?;
            // Cancelled rows stay as internal lease tombstones and removed rows
            // as hidden history, but neither is part of the visible queue.
            let mut query=db.prepare("SELECT rowid,state,CASE WHEN state='completed' THEN COALESCE((SELECT r.path FROM receipts r WHERE r.account=t.account AND r.peer=CAST(t.peer AS TEXT) AND r.message=t.message AND r.media=t.media AND (t.receipt_path IS NULL OR r.path=t.receipt_path) ORDER BY r.finished DESC,r.rowid DESC LIMIT 1),relative) ELSE relative END,bytes,reason,attempt,available,peer,message,t.media,space_blocked,user_blocked,space_offset,write_authorized,origin,started,dedup_mark,
                COALESCE((SELECT json_extract(g.dialog,'$.title') FROM tracked_groups g WHERE g.account=t.account AND g.peer=t.peer AND json_valid(g.dialog)),source_title),
                CASE WHEN t.rowid NOT IN (SELECT value FROM json_each(?3)) THEN source_poster END
                FROM tasks t WHERE account=?1 AND root=?2 AND state NOT IN ('cancelled','removed') ORDER BY state='downloading' DESC,state IN ('completed','skipped') ASC,priority DESC,rowid DESC")?;
            let rows=query.query_map(params![account,root,known],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"state":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,"bytes":r.get::<_,i64>(3)?,"reason":r.get::<_,Option<String>>(4)?,"attempt":r.get::<_,i64>(5)?,"available":r.get::<_,i64>(6)?,"peer":r.get::<_,i64>(7)?.to_string(),"message":r.get::<_,i32>(8)?,"media_id":r.get::<_,Option<String>>(9)?,"spaceBlocked":r.get::<_,bool>(10)?,"userBlocked":r.get::<_,bool>(11)?,"spaceOffset":r.get::<_,i64>(12)?,"writeAuthorized":r.get::<_,bool>(13)?,"origin":r.get::<_,String>(14)?,"started":r.get::<_,bool>(15)?,"dedupMark":r.get::<_,bool>(16)?,
                "groupTitle":r.get::<_,Option<String>>(17)?,"poster":r.get::<_,Option<String>>(18)?})))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
}
#[cfg(test)]
mod tests;
