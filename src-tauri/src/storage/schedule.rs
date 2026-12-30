use super::*;
use serde_json::Value;

// Distinguish scheduled claims from manual/remote runs of the same subscription.
// The temporary status is replaced by end_sync or startup recovery.
pub(super) const SCHEDULED_RUN: &str = "计划同步中";
pub(super) const BUSY_RETRY_SECONDS: i64 = 60;

pub struct Schedule {
    pub mode: String,
    pub value: i64,
    pub proxy: String,
}

pub struct Due {
    pub run: i64,
    pub id: i64,
    pub peer: String,
    pub root: String,
    pub proxy: String,
    pub options: Value,
}

// Daily values are minutes after UTC midnight. Coalesce missed periods.
fn next(mode: &str, value: i64, now: i64) -> Result<i64> {
    if !(0..=253402300799).contains(&now) {
        return Err(Error::StalePage);
    }
    match mode {
        "startup" if value == 0 => Ok(0),
        "interval" if (1..=1440).contains(&value) => Ok(now + value * 60),
        "daily" if (0..1440).contains(&value) => {
            let today = now - now % 86400 + value * 60;
            Ok(if today > now { today } else { today + 86400 })
        }
        _ => Err(Error::StalePage),
    }
}

impl Store {
    pub fn set_schedule(
        &self,
        account: i64,
        id: i64,
        revision: i64,
        plan: Option<Schedule>,
        now: i64,
        launch: String,
    ) -> Result<()> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let changed=tx.execute("UPDATE subscriptions SET revision=revision+1 WHERE account=? AND id=? AND revision=? AND NOT EXISTS(SELECT 1 FROM sync_runs WHERE subscription=? AND finished IS NULL)",[account,id,revision,id])?;
            if changed!=1 || launch.is_empty(){return Err(Error::StalePage)}
            tx.execute("DELETE FROM schedules WHERE subscription=?",[id])?;
            if let Some(plan)=plan {
                let due=next(&plan.mode,plan.value,now)?;
                let addr=crate::proxy::endpoint(&plan.proxy).map_err(|_|Error::StalePage)?;
                tx.execute("INSERT INTO schedules(subscription,mode,value,due,launch,proxy) VALUES(?,?,?,?,?,?)",params![id,plan.mode,plan.value,due,launch,addr.to_string()])?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn claim_due(&self, account: i64, now: i64, launch: String) -> Result<Option<Due>> {
        if launch.is_empty() {
            return Err(Error::StalePage);
        }
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let row=tx.query_row("SELECT s.id,s.peer,s.root,s.revision,s.options,p.proxy,p.mode,p.value
                FROM schedules p JOIN subscriptions s ON s.id=p.subscription
                WHERE s.account=?1 AND s.paused=0 AND p.due<=?2 AND (p.mode<>'startup' OR p.launch<>?3)
                AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>?2)
                AND NOT EXISTS(SELECT 1 FROM sync_runs WHERE subscription=s.id AND finished IS NULL)
                ORDER BY p.due,s.id LIMIT 1",params![account,now,launch],|r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,String>(6)?,r.get::<_,i64>(7)?))).optional()?;
            let Some((id,peer,root,revision,raw,proxy,mode,value))=row else{return Ok(None)};
            let proxy=crate::proxy::effective(&proxy).to_owned();
            let options=serde_json::from_str(&raw).map_err(|_|Error::StalePage)?;
            let due=next(&mode,value,now)?;
            tx.execute("INSERT INTO sync_runs(subscription,revision,started,result) VALUES(?,?,?,?)",params![id,revision,now,SCHEDULED_RUN])?;
            let run=tx.last_insert_rowid();
            tx.execute("UPDATE schedules SET due=?,launch=? WHERE subscription=?",params![due,launch,id])?;
            tx.commit()?;
            Ok(Some(Due{run,id,peer:peer.to_string(),root,proxy,options}))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::subscriptions::Change;
    use serde_json::json;
    fn plan(mode: &str, value: i64) -> Option<Schedule> {
        Some(Schedule {
            mode: mode.into(),
            value,
            proxy: "127.0.0.1:7890".into(),
        })
    }
    fn setup() -> (tempfile::TempDir, Store, i64) {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        let id = db
            .add_subscription(1, -12, "root".into(), json!({"mode":"week"}))
            .unwrap();
        (tmp, db, id)
    }
    #[test]
    fn startup_once_and_manual_default() {
        let (_dir, db, id) = setup();
        let claim = |boot: &str| db.claim_due(1, 100, boot.into()).unwrap();
        assert!(claim("a").is_none());
        let mut startup = plan("startup", 0).unwrap();
        startup.proxy = " \t".into();
        db.set_schedule(1, id, 1, Some(startup), 100, "a".into())
            .unwrap();
        assert!(claim("a").is_none());
        let job = claim("b").unwrap();
        assert_eq!(job.proxy, "127.0.0.1:7890");
        assert_eq!(
            (job.id, job.peer.as_str(), job.root.as_str()),
            (id, "-12", "root")
        );
        assert!(claim("c").is_none());
        db.end_sync(1, job.run, "完成", 0).unwrap();
        assert!(claim("b").is_none());
        db.set_schedule(1, id, 2, None, 100, "b".into()).unwrap();
        assert!(claim("c").is_none());
    }
    #[test]
    fn busy_scheduled_claim_retries_after_restart_then_resumes_cadence() {
        for (mode, value) in [("startup", 0), ("daily", 0), ("interval", 5)] {
            let (dir, db, id) = setup();
            db.set_schedule(1, id, 1, plan(mode, value), 100, "a".into())
                .unwrap();
            let now = 86400;
            let run = db.claim_due(1, now, "b".into()).unwrap().unwrap().run;
            assert!(db.end_sync(2, run, "账号正被使用", 0).is_err());
            db.end_sync(1, run, "账号正被使用", 0).unwrap();
            assert!(db.claim_due(1, now, "b".into()).unwrap().is_none());
            drop(db);
            let db = Store::open(&dir.path().join("db")).unwrap();
            let retry = now + BUSY_RETRY_SECONDS;
            let row = &db.subscriptions(1).unwrap()[0];
            assert_eq!(row["schedule"]["due"], retry);
            assert_eq!(row["runs"][0]["result"], "账号正被使用");
            assert!(db.claim_due(1, retry - 1, "c".into()).unwrap().is_none());
            let job = db.claim_due(1, retry, "b".into()).unwrap().unwrap();
            assert_ne!(job.run, run);
            db.end_sync(1, job.run, "账号正被使用", 0).unwrap();
            assert!(db.claim_due(1, retry + 15, "b".into()).unwrap().is_none());
            let ready = retry + BUSY_RETRY_SECONDS;
            let job = db.claim_due(1, ready, "b".into()).unwrap().unwrap();
            db.end_sync(1, job.run, "完成", 1).unwrap();
            assert!(db.end_sync(1, run, "账号正被使用", 0).is_err());
            let due = match mode {
                "startup" => 0,
                "daily" => 2 * 86400,
                _ => ready + 300,
            };
            assert_eq!(db.subscriptions(1).unwrap()[0]["schedule"]["due"], due);
            assert!(
                db.claim_due(1, ready + BUSY_RETRY_SECONDS, "b".into())
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn busy_manual_run_and_non_busy_failure_do_not_rearm_schedule() {
        let (_dir, db, id) = setup();
        db.set_schedule(1, id, 1, plan("startup", 0), 100, "a".into())
            .unwrap();
        let (manual, _, _) = db.begin_sync(1, id, 2, "root".into()).unwrap();
        db.end_sync(1, manual, "账号正被使用", 0).unwrap();
        assert_eq!(db.subscriptions(1).unwrap()[0]["schedule"]["due"], 0);
        let job = db.claim_due(1, 100, "b".into()).unwrap().unwrap();
        db.end_sync(1, job.run, "账号或目录已变更", 0).unwrap();
        assert!(db.claim_due(1, 1000, "b".into()).unwrap().is_none());
    }

    #[test]
    fn busy_retry_and_finish_commit_together() {
        let (_dir, db, id) = setup();
        db.set_schedule(1, id, 1, plan("daily", 0), 100, "a".into())
            .unwrap();
        let job = db.claim_due(1, 86400, "b".into()).unwrap().unwrap();
        db.call(|c| {
            c.execute_batch(
                "CREATE TRIGGER reject_finish BEFORE UPDATE OF finished ON sync_runs
                BEGIN SELECT RAISE(ABORT,'reject'); END;",
            )?;
            Ok(())
        })
        .unwrap();
        assert!(db.end_sync(1, job.run, "账号正被使用", 0).is_err());
        let row = &db.subscriptions(1).unwrap()[0];
        assert_eq!(row["schedule"]["due"], 2 * 86400);
        assert!(row["runs"][0]["finished"].is_null());
        db.call(|c| {
            c.execute_batch("DROP TRIGGER reject_finish")?;
            Ok(())
        })
        .unwrap();
        db.end_sync(1, job.run, "账号正被使用", 0).unwrap();
        assert!(
            db.claim_due(1, 86400 + BUSY_RETRY_SECONDS, "b".into())
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn daily_midnight_restart_and_coalesced_sleep() {
        let (dir, db, id) = setup();
        db.set_schedule(1, id, 1, plan("daily", 0), 86390, "a".into())
            .unwrap();
        assert!(db.claim_due(1, 86399, "a".into()).unwrap().is_none());
        drop(db);
        let db = Store::open(&dir.path().join("db")).unwrap();
        let job = db.claim_due(1, 5 * 86400 + 9, "b".into()).unwrap().unwrap();
        db.end_sync(1, job.run, "完成", 1).unwrap();
        assert!(
            db.claim_due(1, 6 * 86400 - 1, "b".into())
                .unwrap()
                .is_none()
        );
        assert!(db.claim_due(1, 6 * 86400, "b".into()).unwrap().is_some());
    }
    #[test]
    fn interval_pause_cooldown_and_rollback() {
        let (_dir, db, id) = setup();
        let claim = |t| db.claim_due(1, t, "a".into()).unwrap();
        for p in [
            plan("interval", 0),
            plan("daily", 1440),
            Some(Schedule {
                mode: "startup".into(),
                value: 0,
                proxy: "0.0.0.0:80".into(),
            }),
        ] {
            assert!(db.set_schedule(1, id, 1, p, 100, "a".into()).is_err());
        }
        db.set_schedule(1, id, 1, plan("interval", 5), 100, "a".into())
            .unwrap();
        assert!(claim(399).is_none());
        db.change_subscription(1, id, 2, Change::Pause(true))
            .unwrap();
        assert!(claim(400).is_none());
        db.change_subscription(1, id, 3, Change::Pause(false))
            .unwrap();
        db.call(|c| {
            c.execute("INSERT INTO platform_wait VALUES(1,500)", [])?;
            Ok(())
        })
        .unwrap();
        assert!(claim(499).is_none());
        assert!(db.claim_due(2, 500, "a".into()).unwrap().is_none());
        let job = claim(500).unwrap();
        assert!(claim(900).is_none());
        db.end_sync(1, job.run, "完成", 0).unwrap();
        assert!(claim(799).is_none());
        assert!(claim(800).is_some());
    }
}
