//! Charge the UTC dispatch period. Unconfirmed transfers retain the entire reservation.
use super::{Error, Result, Store, queue::Job};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
mod ledger;
pub(super) use ledger::LEDGER;
pub(super) const SCHEMA:&str="CREATE TABLE quotas(account INTEGER PRIMARY KEY REFERENCES accounts(id),daily INTEGER NOT NULL,monthly INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL) STRICT;
CREATE TABLE traffic(id INTEGER PRIMARY KEY AUTOINCREMENT,account INTEGER NOT NULL REFERENCES accounts(id),day TEXT NOT NULL,reserved INTEGER NOT NULL CHECK(reserved>0),effective INTEGER CHECK(effective BETWEEN 0 AND reserved)) STRICT;
CREATE INDEX traffic_period ON traffic(account,day);";
#[derive(Clone, Copy)]
struct Policy {
    daily: i64,
    monthly: i64,
    start: i64,
    end: i64,
}
impl Policy {
    fn allows(self, t: i64) -> bool {
        match self.start.cmp(&self.end) {
            std::cmp::Ordering::Equal => true,
            std::cmp::Ordering::Less => (self.start..self.end).contains(&t),
            std::cmp::Ordering::Greater => t >= self.start || t < self.end,
        }
    }
}
struct Snapshot {
    policy: Policy,
    day: String,
    minute: i64,
    today: i64,
    month: i64,
    confirmed: i64,
}
fn snapshot(db: &Connection, account: i64, clock: Option<i64>) -> Result<Snapshot> {
    let policy = db
        .query_row(
            "SELECT daily,monthly,start,end FROM quotas WHERE account=?",
            [account],
            |r| {
                Ok(Policy {
                    daily: r.get(0)?,
                    monthly: r.get(1)?,
                    start: r.get(2)?,
                    end: r.get(3)?,
                })
            },
        )
        .optional()?
        .unwrap_or(Policy {
            daily: 20_000_000_000,
            monthly: 600_000_000_000,
            start: 0,
            end: 0,
        });
    let (day, minute): (String, i64) = db.query_row(
        "SELECT date(t,'unixepoch'),t%86400/60 FROM (SELECT coalesce(?1,unixepoch()) t)",
        [clock],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let (today,month,confirmed)=db.query_row("SELECT coalesce(sum(coalesce(effective,reserved)) FILTER(WHERE day=?2),0),coalesce(sum(coalesce(effective,reserved)),0),coalesce(sum(effective),0) FROM traffic WHERE account=?1 AND day>=date(?2,'start of month') AND day<date(?2,'start of month','+1 month')",params![account,day],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    Ok(Snapshot {
        policy,
        day,
        minute,
        today,
        month,
        confirmed,
    })
}
impl Store {
    pub fn quota(&self, account: i64, settings: Option<[i64; 4]>) -> Result<Value> {
        self.call(move|db|{
 let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
 if let Some([daily,monthly,start,end])=settings{
 if ![daily,monthly].iter().all(|n|(1..=9_000_000_000_000_000).contains(n)) || !(0..1440).contains(&start)|| !(0..1440).contains(&end){return Err(Error::StalePage)}
 tx.execute("INSERT INTO quotas VALUES(?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET daily=excluded.daily,monthly=excluded.monthly,start=excluded.start,end=excluded.end",params![account,daily,monthly,start,end])?;
 }
 let s=snapshot(&tx,account,None)?;tx.commit()?;
 let p=s.policy;
 Ok(json!({"daily":p.daily,"monthly":p.monthly,"start":p.start,"end":p.end,"open":p.allows(s.minute),"day":s.day,"today":s.today,"month":s.month,"confirmed":s.confirmed}))
 })
    }
    pub fn reserve(&self, job: &Job) -> Result<std::result::Result<i64, &'static str>> {
        self.reserve_at(job, None)
    }
    fn reserve_at(
        &self,
        job: &Job,
        clock: Option<i64>,
    ) -> Result<std::result::Result<i64, &'static str>> {
        let (a, id, attempt) = (job.account, job.id, job.attempt);
        self.call(move|db|{
 let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
 let size:i64=tx.query_row("SELECT bytes FROM tasks WHERE account=? AND rowid=? AND attempt=? AND state='downloading'",params![a,id,attempt],|r|r.get(0))?;
 let s=snapshot(&tx,a,clock)?;
 if !s.policy.allows(s.minute){return Ok(Err("当前不在下载时段"))}
 if size>s.policy.daily-s.today{return Ok(Err("日额度不足以预留下一文件"))}
 if size>s.policy.monthly-s.month{return Ok(Err("月额度不足以预留下一文件"))}
 tx.execute("INSERT INTO traffic(account,day,reserved) VALUES(?,?,?)",params![a,s.day,size])?;
 let key=tx.last_insert_rowid();
 ledger::bind(&tx,a,id,attempt,key)?;
 tx.commit()?;Ok(Ok(key))
 })
    }
    pub fn settle(&self, account: i64, key: i64, reused: i64) -> Result<()> {
        self.call(move|db|{
 if db.execute("UPDATE traffic SET effective=reserved-? WHERE account=? AND id=? AND effective IS NULL",params![reused,account,key])?!=1{return Err(Error::StalePage)} Ok(())
 })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quota_pair_cross_year_late_settlement() {
        const JAN: i64 = 1_735_689_600; // 2025-01-01 00:00 UTC
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.quota(1, Some([20, 20, 1380, 60])).unwrap();
        let rows = [12, 8, 20, 1].into_iter().enumerate().map(|(i, size)| {
            json!({"peer":"-7","message_id":i+1,"media_id":format!("photo:{i}"),"size":size,"path":format!("-7/{i}.jpg")})
        }).collect();
        db.enqueue(1, "r".into(), rows).unwrap();
        let next = |db: &Store| db.claim_next(1, "r".into()).unwrap().unwrap();
        let totals = |db: &Store, at| {
            db.call(move |c| {
                let s = snapshot(c, 1, Some(at))?;
                Ok((s.today, s.month, s.confirmed))
            })
            .unwrap()
        };
        let a = db.reserve_at(&next(&db), Some(JAN - 2)).unwrap().unwrap();
        let b = db.reserve_at(&next(&db), Some(JAN - 1)).unwrap().unwrap();
        assert_eq!(totals(&db, JAN - 1), (20, 20, 0));
        assert_eq!(totals(&db, JAN), (0, 0, 0));
        db.settle(1, b, 3).unwrap();
        assert_eq!(totals(&db, JAN - 1), (17, 17, 5));
        assert!(db.settle(1, a, 13).is_err());
        db.settle(1, a, 2).unwrap();
        assert_eq!(totals(&db, JAN), (0, 0, 0));
        let key = db.reserve_at(&next(&db), Some(JAN)).unwrap().unwrap();
        db.settle(1, key, 0).unwrap();
        drop(db);
        let db = Store::open(&path).unwrap();
        assert_eq!(totals(&db, JAN - 1), (15, 15, 15));
        assert_eq!(totals(&db, JAN), (20, 20, 20));
        let last = next(&db);
        assert_eq!(
            db.reserve_at(&last, Some(JAN + 1)).unwrap(),
            Err("日额度不足以预留下一文件")
        );
        assert_eq!(
            db.reserve_at(&last, Some(JAN + 86400)).unwrap(),
            Err("月额度不足以预留下一文件")
        );
        assert_eq!(totals(&db, JAN + 86400), (0, 20, 20));
        println!(
            "PASS simulated UTC rollover: old reservations 12+8=20 B, reused 2+3=5 B, old effective 15 B; new period 20 B; next byte refused after reopen and next day"
        );
    }

    #[test]
    fn quota_midnight_month_restart_and_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        assert!(db.quota(1, Some([10, 14, 1440, 0])).is_err());
        db.quota(1, Some([10, 14, 1380, 60])).unwrap();
        db.enqueue(1,"r".into(),(1..=5).map(|i|json!({"peer":"-7","message_id":i,"media_id":"photo:1","size":8,"path":format!("-7/{i}.jpg")})).collect()).unwrap();
        let next = |db: &Store| db.claim_next(1, "r".into()).unwrap().unwrap();
        let jan = 1735689600;
        let j = next(&db);
        assert!(db.reserve_at(&j, Some(jan + 3600)).unwrap().is_err());
        let k = db.reserve_at(&j, Some(jan + 23 * 3600)).unwrap().unwrap();
        drop(db);
        let db = Store::open(&path).unwrap();
        let j2 = next(&db);
        assert_eq!(
            db.reserve_at(&j2, Some(jan + 86399)).unwrap(),
            Err("日额度不足以预留下一文件")
        );
        assert_eq!(
            db.reserve_at(&j2, Some(jan + 86400)).unwrap(),
            Err("月额度不足以预留下一文件")
        );
        assert!(db.settle(2, k, 8).is_err());
        db.settle(1, k, 2).unwrap();
        assert!(db.settle(1, k, 2).is_err());
        db.reserve_at(&j2, Some(jan + 86400)).unwrap().unwrap();
        let j3 = next(&db);
        assert!(db.reserve_at(&j3, Some(jan + 172800)).unwrap().is_err());
        db.reserve_at(&j3, Some(jan + 31 * 86400)).unwrap().unwrap();
        db.call(move |db| {
            let s = snapshot(db, 1, Some(jan + 86400))?;
            assert_eq!((s.today, s.month, s.confirmed), (8, 14, 6));
            Ok(())
        })
        .unwrap();
    }
}
