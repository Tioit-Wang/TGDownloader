//! Dispatch is serialized by Store. Every completion must match the attempt
//! that acquired the row; pausing/cancelling invalidates that lease.
use super::{Error, Result, Store};
mod backoff;
pub use backoff::Backoff;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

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
        let mut inserted = 0;
        for row in rows {
            let peer = row["peer"]
                .as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .ok_or(Error::StalePage)?;
            let relative = row["path"].as_str().ok_or(Error::StalePage)?;
            if relative.contains(['\\', ':'])
                || relative.split('/').any(|s| matches!(s, "" | "." | ".."))
            {
                return Err(Error::StalePage);
            }
            // Hidden tombstones (cancelled/removed) never block a new request.
            // `attempt` is deliberately preserved so a late engine lease can
            // never complete a re-enqueued row that reuses the same rowid.
            inserted+=tx.execute("INSERT INTO tasks(account,peer,message,media,bytes,root,relative,layout)
                  VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,peer,message,media) DO UPDATE SET
                  bytes=excluded.bytes,root=excluded.root,relative=excluded.relative,layout=excluded.layout,
                  state='waiting',reason=NULL,available=0,priority=0,network_failures=0,failed_at=NULL,
                  receipt_path=NULL,receipt_copy=NULL,duration_ms=NULL,favorite=0
                  WHERE (tasks.root IS NULL AND tasks.state='waiting') OR tasks.state IN ('cancelled','removed','skipped')",
                  params![account,peer,row["message_id"].as_i64(),row["media_id"].as_str(),row["size"].as_i64(),root,relative,row["layout"].as_str().unwrap_or("{group}/{file}")])?;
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
        self.call(move|db|{
            let job=db.query_row("UPDATE tasks SET state='downloading',attempt=attempt+1,reason=NULL,available=0
                WHERE rowid=(SELECT rowid FROM tasks WHERE account=? AND root=? AND relative IS NOT NULL
                AND state IN ('waiting','cooldown') AND available<=unixepoch()
                AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch())
                ORDER BY priority DESC,rowid LIMIT 1)
                RETURNING rowid,attempt,peer,message,media,bytes,relative,layout",params![account,root],|r|{
                    Ok(Job{id:r.get(0)?,account,attempt:r.get(1)?,row:json!({"peer":r.get::<_,i64>(2)?.to_string(),"message_id":r.get::<_,i64>(3)?,"media_id":r.get::<_,String>(4)?,"size":r.get::<_,i64>(5)?,"path":r.get::<_,String>(6)?,"layout":r.get::<_,String>(7)?})})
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
                "UPDATE tasks SET state='paused' WHERE account=? AND rowid=? AND state IN ('waiting','downloading','cooldown')"
            }
            Control::Resume => {
                "UPDATE tasks SET state=CASE WHEN available>unixepoch() THEN 'cooldown' ELSE 'waiting' END,reason=NULL WHERE account=? AND rowid=? AND state='paused'"
            }
            Control::Retry => {
                "UPDATE tasks SET state='waiting',reason=NULL,network_failures=0 WHERE account=? AND rowid=? AND state IN ('failed','skipped')"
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
        self.call(move|db|Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE account=? AND rowid=? AND attempt=? AND state='downloading')",params![account,id,attempt],|r|r.get(0))?))
    }
    pub fn complete_job(&self, job: Job, receipt: Value) -> Result<bool> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let won=tx.execute("UPDATE tasks SET state='completed',receipt_path=? WHERE account=? AND rowid=? AND attempt=? AND state='downloading' AND bytes=?",params![receipt["file"].as_str(),job.account,job.id,job.attempt,receipt["bytes"].as_i64()])?;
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
        self.call(move|db|{
            // Cancelled rows stay as internal lease tombstones and removed rows
            // as hidden history, but neither is part of the visible queue.
            let mut query=db.prepare("SELECT rowid,state,CASE WHEN state='completed' THEN COALESCE((SELECT r.path FROM receipts r WHERE r.account=t.account AND r.peer=CAST(t.peer AS TEXT) AND r.message=t.message AND r.media=t.media AND (t.receipt_path IS NULL OR r.path=t.receipt_path) ORDER BY r.finished DESC,r.rowid DESC LIMIT 1),relative) ELSE relative END,bytes,reason,attempt,available,peer,message,t.media FROM tasks t WHERE account=? AND root=? AND state NOT IN ('cancelled','removed') ORDER BY state='downloading' DESC,state IN ('completed','skipped') ASC,priority DESC,rowid DESC")?;
            let rows=query.query_map(params![account,root],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"state":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,"bytes":r.get::<_,i64>(3)?,"reason":r.get::<_,Option<String>>(4)?,"attempt":r.get::<_,i64>(5)?,"available":r.get::<_,i64>(6)?,"peer":r.get::<_,i64>(7)?.to_string(),"message":r.get::<_,i32>(8)?,"media_id":r.get::<_,Option<String>>(9)?})))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
}
#[cfg(test)]
mod tests;
