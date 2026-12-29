use super::*;

pub(crate) const PROFILE_BUSY: &str = "账号正被使用";
use serde_json::{Value, json};

pub enum Change {
    Replace { root: String, options: Value },
    Pause(bool),
    Delete,
}

impl Store {
    pub fn add_subscription(
        &self,
        account: i64,
        peer: i64,
        root: String,
        options: Value,
    ) -> Result<i64> {
        if !options.is_object() {
            return Err(Error::StalePage);
        }
        self.call(move |db| {
            db.execute(
                "INSERT INTO subscriptions(account,peer,root,options) VALUES(?,?,?,?)",
                params![account, peer, root, options.to_string()],
            )?;
            Ok(db.last_insert_rowid())
        })
    }

    pub fn subscriptions(&self, account: i64) -> Result<Vec<Value>> {
        self.call(move|db|{
            let mut query=db.prepare("SELECT id,peer,root,options,paused,revision,mode,value,due,proxy FROM subscriptions LEFT JOIN schedules ON subscription=id WHERE account=? ORDER BY id")?;
            let mut runs=db.prepare("SELECT started,finished,CASE WHEN finished IS NOT NULL THEN result END,added,revision FROM sync_runs WHERE subscription=? ORDER BY id DESC LIMIT 20")?;
            let mut rows=query.query([account])?;
            let mut items=Vec::new();
            while let Some(row)=rows.next()?{
                let id:i64=row.get(0)?;
                let options:Value=serde_json::from_str(&row.get::<_,String>(3)?).map_err(|_|Error::StalePage)?;
                let recent=runs.query_map([id],|r|Ok(json!({"started":r.get::<_,i64>(0)?,"finished":r.get::<_,Option<i64>>(1)?,"result":r.get::<_,Option<String>>(2)?,"added":r.get::<_,i64>(3)?,"revision":r.get::<_,i64>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
                let schedule=row.get::<_,Option<String>>(6)?.map(|mode| -> rusqlite::Result<Value>{Ok(json!({"mode":mode,"value":row.get::<_,i64>(7)?,"due":row.get::<_,i64>(8)?,"proxy":row.get::<_,String>(9)?}))}).transpose()?;
                items.push(json!({"id":id,"peer":row.get::<_,i64>(1)?.to_string(),"root":row.get::<_,String>(2)?,"options":options,"paused":row.get::<_,bool>(4)?,"revision":row.get::<_,i64>(5)?,"runs":recent,"schedule":schedule}));
            }
            Ok(items)
        })
    }

    pub fn change_subscription(
        &self,
        account: i64,
        id: i64,
        revision: i64,
        change: Change,
    ) -> Result<()> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM subscriptions WHERE account=? AND id=? AND revision=? AND NOT EXISTS(SELECT 1 FROM sync_runs WHERE subscription=? AND finished IS NULL))",[account,id,revision,id],|r|r.get(0))?;
            if !valid{return Err(Error::StalePage)}
            match change{
                Change::Replace{root,options}=>{
                    if !options.is_object(){return Err(Error::StalePage)}
                    tx.execute("UPDATE subscriptions SET root=?,options=?,revision=revision+1 WHERE id=?",params![root,options.to_string(),id])?;
                },
                Change::Pause(paused)=>{tx.execute("UPDATE subscriptions SET paused=?,revision=revision+1 WHERE id=?",params![paused,id])?;},
                Change::Delete=>{tx.execute("DELETE FROM subscriptions WHERE id=?",[id])?;},
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn begin_sync(
        &self,
        account: i64,
        id: i64,
        revision: i64,
        root: String,
    ) -> Result<(i64, String, Value)> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (peer,raw):(i64,String)=tx.query_row("SELECT peer,options FROM subscriptions WHERE account=? AND id=? AND revision=? AND root=? AND paused=0",params![account,id,revision,root],|r|Ok((r.get(0)?,r.get(1)?)))?;
            let options=serde_json::from_str(&raw).map_err(|_|Error::StalePage)?;
            tx.execute("INSERT INTO sync_runs(subscription,revision) VALUES(?,?)",[id,revision])?;
            let run=tx.last_insert_rowid();
            tx.commit()?;
            Ok((run,peer.to_string(),options))
        })
    }

    pub fn end_sync(
        &self,
        account: i64,
        run: i64,
        result: &'static str,
        added: usize,
    ) -> Result<()> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if result == PROFILE_BUSY && added == 0 {
                // Profile acquisition precedes any scan. Re-arm this scheduled
                // claim only, with a durable minimum interval between attempts.
                // Empty launch cannot match a valid boot, even after restart.
                tx.execute(
                    "UPDATE schedules SET due=r.started+?1,launch=CASE WHEN mode='startup' THEN '' ELSE launch END
                     FROM sync_runs r JOIN subscriptions s ON s.id=r.subscription AND s.revision=r.revision
                     WHERE schedules.subscription=s.id AND s.account=?2 AND r.id=?3
                       AND r.finished IS NULL AND r.result=?4",
                    params![schedule::BUSY_RETRY_SECONDS, account, run, schedule::SCHEDULED_RUN],
                )?;
            }
            let changed = tx.execute(
                "UPDATE sync_runs SET finished=unixepoch(),result=?,added=?
                 WHERE id=? AND finished IS NULL AND subscription IN (SELECT id FROM subscriptions WHERE account=?)",
                params![result, i64::try_from(added).map_err(|_| Error::StalePage)?, run, account],
            )?;
            if changed != 1 {
                return Err(Error::StalePage);
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Only during startup, while holding the exclusive profile lock.
    pub fn recover_sync(&self, account: i64) -> Result<usize> {
        self.call(move|db|Ok(db.execute("UPDATE sync_runs SET finished=unixepoch(),result='上次同步中断，按已提交页面继续' WHERE finished IS NULL AND subscription IN (SELECT id FROM subscriptions WHERE account=?)",[account])?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn revisions_locking_and_recovery() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("tasks.db");
        let db = Store::open(&path).unwrap();
        for user in [1, 2] {
            db.register(user, user.to_string().repeat(64)).unwrap();
        }
        let opts = json!({"mode":"incremental"});
        let id = db
            .add_subscription(1, -12, "a".into(), opts.clone())
            .unwrap();
        assert!(
            db.add_subscription(1, -12, "b".into(), opts.clone())
                .is_err()
        );
        db.add_subscription(2, -12, "b".into(), opts.clone())
            .unwrap();
        assert!(db.change_subscription(2, id, 1, Change::Delete).is_err());
        db.change_subscription(1, id, 1, Change::Pause(true))
            .unwrap();
        assert!(db.begin_sync(1, id, 2, "a".into()).is_err());
        assert!(db.change_subscription(1, id, 1, Change::Delete).is_err());
        db.change_subscription(
            1,
            id,
            2,
            Change::Replace {
                root: "b".into(),
                options: json!({"mode":"week"}),
            },
        )
        .unwrap();
        assert!(db.begin_sync(1, id, 3, "b".into()).is_err());
        db.change_subscription(1, id, 3, Change::Pause(false))
            .unwrap();
        assert!(db.begin_sync(1, id, 4, "a".into()).is_err());
        let (run, peer, rules) = db.begin_sync(1, id, 4, "b".into()).unwrap();
        assert_eq!(peer, "-12");
        assert_eq!(rules["mode"], "week");
        assert!(db.begin_sync(1, id, 4, "b".into()).is_err());
        assert!(db.change_subscription(1, id, 4, Change::Delete).is_err());
        assert!(db.end_sync(2, run, "完成", 1).is_err());
        drop(db);
        let db = Store::open(&path).unwrap();
        assert_eq!(db.recover_sync(2).unwrap(), 0);
        assert_eq!(db.recover_sync(1).unwrap(), 1);
        assert!(db.end_sync(1, run, "完成", 1).is_err());
        let (run, _, _) = db.begin_sync(1, id, 4, "b".into()).unwrap();
        db.end_sync(1, run, "完成", 3).unwrap();
        let items = db.subscriptions(1).unwrap();
        assert_eq!(items[0]["runs"][0]["added"], 3);
        assert_eq!(items[0]["runs"].as_array().unwrap().len(), 2);
        db.change_subscription(1, id, 4, Change::Delete).unwrap();
        assert!(db.subscriptions(1).unwrap().is_empty());
        assert_eq!(db.subscriptions(2).unwrap().len(), 1);
    }
}
