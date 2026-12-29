use super::*;

#[derive(Debug, PartialEq)]
pub enum Backoff {
    Stopped,
    Exhausted,
    Wait(u32),
}

impl Store {
    pub fn retry_pending(&self, job: &Job) -> Result<bool> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE account=? AND rowid=? AND attempt=? AND state='cooldown' AND network_failures>0)",params![account,id,attempt],|r|r.get(0))?))
    }
    pub fn network_failure(&self, job: &Job) -> Result<Backoff> {
        let (account, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let prior:Option<u8>=tx.query_row("SELECT network_failures FROM tasks WHERE account=? AND rowid=? AND attempt=? AND state='downloading'",params![account,id,attempt],|r|r.get(0)).optional()?;
            let Some(prior)=prior else{return Ok(Backoff::Stopped)};
            let wait=[5u32,15,60].get(usize::from(prior)).copied();
            let (state,reason,outcome)=match wait {
                Some(n)=>("cooldown",format!("连接中断，{n} 秒后重试（{}/3）",prior+1),Backoff::Wait(n)),
                None=>("failed","连接中断，自动重试已达上限，请检查代理后手动重试".into(),Backoff::Exhausted)
            };
            tx.execute("UPDATE tasks SET network_failures=?,state=?,reason=?,available=CASE WHEN ?4 IS NULL THEN 0 ELSE unixepoch()+?4 END WHERE account=?5 AND rowid=?6",params![(prior+1).min(4),state,reason,wait,account,id])?;
            tx.commit()?;
            Ok(outcome)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn network_failure_budget_survives_restart_pause_and_stale_events() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.enqueue(
            1,
            "root".into(),
            vec![
                json!({"peer":"-7","message_id":1,"media_id":"photo:1","size":3,"path":"-7/1.jpg"}),
            ],
        )
        .unwrap();
        drop(db);
        let next = |db: &Store| db.claim_next(1, "root".into()).unwrap().unwrap();
        for delay in [5, 15, 60] {
            let db = Store::open(&path).unwrap();
            let j = next(&db);
            assert_eq!(db.network_failure(&j).unwrap(), Backoff::Wait(delay));
            assert_eq!(db.network_failure(&j).unwrap(), Backoff::Stopped);
            assert!(!db.cooling(1).unwrap());
            assert!(db.control(1, j.id, Control::Pause).unwrap());
            assert!(db.control(1, j.id, Control::Resume).unwrap());
            assert!(db.claim_next(1, "root".into()).unwrap().is_none());
            db.call(|db| {
                db.execute("UPDATE tasks SET available=unixepoch()-1", [])?;
                Ok(())
            })
            .unwrap();
        }
        let db = Store::open(&path).unwrap();
        let j = next(&db);
        assert_eq!(db.network_failure(&j).unwrap(), Backoff::Exhausted);
        assert!(db.claim_next(1, "root".into()).unwrap().is_none());
        assert!(db.control(1, j.id, Control::Retry).unwrap());
        let fresh = next(&db);
        assert_eq!(db.network_failure(&j).unwrap(), Backoff::Stopped);
        assert_eq!(db.network_failure(&fresh).unwrap(), Backoff::Wait(5));
    }
}
