//! One pending delivery per task, never a reusable credit. Removing a binding
//! does not remove or discount the underlying dispatch-period charge.
use super::*;

pub(in crate::storage) const LEDGER: &str = "
CREATE TABLE pending_delivery(
    account INTEGER NOT NULL, task INTEGER NOT NULL, attempt INTEGER NOT NULL,
    charge INTEGER NOT NULL UNIQUE REFERENCES traffic(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, receipt TEXT CHECK(json_valid(receipt)),
    PRIMARY KEY(account,task)
) STRICT;
CREATE TRIGGER retire_delivery AFTER UPDATE OF state ON tasks
WHEN NEW.state IN ('completed','cancelled','removed','skipped') BEGIN
    DELETE FROM pending_delivery WHERE account=OLD.account AND task=OLD.rowid;
END;
CREATE TRIGGER forget_delivery AFTER DELETE ON tasks BEGIN
    DELETE FROM pending_delivery WHERE account=OLD.account AND task=OLD.rowid;
END;";

pub(super) fn bind(db: &Connection, account: i64, id: i64, attempt: i64, key: i64) -> Result<()> {
    let changed = db.execute(
        "INSERT INTO pending_delivery(account,task,attempt,charge,identity,token)
         SELECT account,rowid,attempt,?4,json_array(peer,message,media,bytes,root,relative,layout,path_slot,origin,candidate_id),lower(hex(randomblob(32)))
         FROM tasks WHERE account=?1 AND rowid=?2 AND attempt=?3 AND state='downloading'
         ON CONFLICT(account,task) DO UPDATE SET attempt=excluded.attempt,
         charge=excluded.charge,identity=excluded.identity,receipt=NULL,token=excluded.token
         WHERE pending_delivery.attempt<excluded.attempt AND pending_delivery.receipt IS NULL",
        params![account,id,attempt,key],
    )?;
    if changed != 1 {
        return Err(Error::StalePage);
    }
    Ok(())
}

struct Pending {
    key: i64,
    attempt: i64,
    size: i64,
    receipt: Option<String>,
}

fn pending(db: &Connection, job: &Job) -> Result<Option<Pending>> {
    Ok(db
        .query_row(
            "SELECT p.charge,p.attempt,t.bytes,p.receipt FROM tasks t
         JOIN pending_delivery p ON p.account=t.account AND p.task=t.rowid
         WHERE t.account=? AND t.rowid=? AND t.attempt=? AND t.state='downloading'
         AND t.write_authorized=1 AND t.account IN (SELECT id FROM active_accounts)
         AND t.peer=? AND t.message=? AND t.media=? AND t.bytes=? AND t.relative=?
         AND t.layout=? AND t.path_slot IS ? AND p.identity=json_array(t.peer,t.message,t.media,
             t.bytes,t.root,t.relative,t.layout,t.path_slot,t.origin,t.candidate_id)",
            params![
                job.account,
                job.id,
                job.attempt,
                job.row["peer"].as_str(),
                job.row["message_id"].as_i64(),
                job.row["media_id"].as_str(),
                job.row["size"].as_i64(),
                job.row["path"].as_str(),
                job.row["layout"].as_str(),
                job.row["path_slot"].as_i64()
            ],
            |r| {
                Ok(Pending {
                    key: r.get(0)?,
                    attempt: r.get(1)?,
                    size: r.get(2)?,
                    receipt: r.get(3)?,
                })
            },
        )
        .optional()?)
}

fn finish(
    db: &Connection,
    job: &Job,
    p: &Pending,
    used: i64,
    receipt: Option<&Value>,
) -> Result<()> {
    if !(0..=p.size).contains(&used) || db.execute(
        "UPDATE traffic SET effective=? WHERE account=? AND id=? AND reserved=? AND effective IS NULL",
        params![used,job.account,p.key,p.size],
    )? != 1 { return Err(Error::StalePage); }
    if let Some(r) = receipt {
        if r["bytes"] != p.size
            || r["at"] != job.id
            || r["owns_file"] != true
            || r["file"].as_str().is_none_or(str::is_empty)
            || r["sha256"]
                .as_str()
                .is_none_or(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
            || r["ms"].as_i64().is_none_or(|ms| ms < 0)
            || r["reused"]
                .as_i64()
                .is_none_or(|n| !(0..=p.size).contains(&n))
            || db.execute(
                "UPDATE pending_delivery SET receipt=? WHERE charge=? AND receipt IS NULL",
                params![r.to_string(), p.key],
            )? != 1
        {
            return Err(Error::StalePage);
        }
    }
    Ok(())
}

impl Store {
    /// A fresh reservation uses its exact charge; recovery only probes an older,
    /// still unsettled attempt with identical task, origin, destination and source.
    pub(crate) fn delivery_token(&self, job: &Job, charge: Option<i64>) -> Result<Option<String>> {
        let job = job.clone();
        self.call(move |db| {
            let tx = db.transaction()?;
            let Some(p) = pending(&tx, &job)? else { return Ok(None) };
            let matches = match charge {
                Some(id) => p.key == id && p.attempt == job.attempt,
                None => p.attempt < job.attempt,
            };
            if !matches || p.receipt.is_some() { return Ok(None) }
            Ok(tx.query_row("SELECT p.token FROM pending_delivery p JOIN traffic t ON t.id=p.charge
                WHERE p.charge=? AND t.account=p.account AND t.effective IS NULL AND p.token IS NOT NULL",
                [p.key], |r| r.get(0)).optional()?)
        })
    }

    /// Only after engine completion and independent verification of the file.
    pub fn settle_verified(&self, job: &Job, key: i64, receipt: &Value) -> Result<()> {
        let (job, receipt) = (job.clone(), receipt.clone());
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let p = pending(&tx, &job)?
                .filter(|p| p.key == key && p.attempt == job.attempt)
                .ok_or(Error::StalePage)?;
            let reused = receipt["reused"]
                .as_i64()
                .filter(|n| (0..=p.size).contains(n))
                .ok_or(Error::StalePage)?;
            finish(&tx, &job, &p, p.size - reused, Some(&receipt))?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Return evidence for local re-verification, not permission to send.
    pub fn verified_delivery(&self, job: &Job) -> Result<Option<Value>> {
        let job = job.clone();
        self.call(move |db| {
            pending(db, &job)?
                .filter(|p| p.attempt < job.attempt)
                .and_then(|p| p.receipt)
                .map(|s| serde_json::from_str(&s).map_err(|_| Error::StalePage))
                .transpose()
        })
    }

    /// A trusted publication record proves delivery, not how much was reused.
    /// Keep the whole previous dispatch charge, even across a UTC rollover.
    pub fn recover_delivery(&self, job: &Job, receipt: &Value) -> Result<bool> {
        let (job, receipt) = (job.clone(), receipt.clone());
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some(p) =
                pending(&tx, &job)?.filter(|p| p.attempt < job.attempt && p.receipt.is_none())
            else {
                return Ok(false);
            };
            finish(&tx, &job, &p, p.size, Some(&receipt))?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Only a trusted final upper bound on this dispatch's network bytes is
    /// sufficient. Progress, part length and a disk error are not such bounds.
    pub fn settle_interrupted(&self, job: &Job, key: i64, transferred: i64) -> Result<()> {
        let job = job.clone();
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let p = pending(&tx, &job)?
                .filter(|p| p.key == key && p.attempt == job.attempt)
                .ok_or(Error::StalePage)?;
            finish(&tx, &job, &p, transferred, None)?;
            tx.commit()?;
            Ok(())
        })
    }
}

#[cfg(test)]
#[test]
fn low_space_releases_only_confirmed_unused_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("tasks.db");
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.quota(1, Some([11, 11, 0, 0])).unwrap();
    db.enqueue(
        1,
        "r".into(),
        vec![json!({"peer":"-7","message_id":1,"media_id":"photo:1","size":8,"path":"-7/1.jpg"})],
    )
    .unwrap();
    let first = db.claim_next(1, "r".into()).unwrap().unwrap();
    let key = db.reserve(&first).unwrap().unwrap();
    assert!(db.settle_interrupted(&first, key, -1).is_err());
    assert!(db.settle_interrupted(&first, key, 9).is_err());
    assert!(db.settle_interrupted(&first, key + 1, 0).is_err());
    assert_eq!(db.quota(1, None).unwrap()["today"], 8);
    db.settle_interrupted(&first, key, 3).unwrap();
    assert!(db.settle_interrupted(&first, key, 0).is_err());
    assert!(db.pause_space(&first, 2).unwrap());
    drop(db);
    let db = Store::open(&path).unwrap();
    assert!(db.clear_space(first.clone(), "r".into()).unwrap());
    let retry = db.claim_next(1, "r".into()).unwrap().unwrap();
    assert!(db.verified_delivery(&retry).unwrap().is_none());
    db.quota(1, Some([10, 11, 0, 0])).unwrap();
    assert!(db.reserve(&retry).unwrap().is_err());
    db.quota(1, Some([11, 11, 0, 0])).unwrap();
    let second = db.reserve(&retry).unwrap().unwrap();
    assert!(db.settle_interrupted(&first, second, 0).is_err());
    assert!(db.pause_space(&retry, 6).unwrap());
    assert!(db.clear_space(retry, "r".into()).unwrap());
    let unknown = db.claim_next(1, "r".into()).unwrap().unwrap();
    assert!(db.reserve(&unknown).unwrap().is_err());
    let q = db.quota(1, None).unwrap();
    assert_eq!(
        (q["today"].as_i64(), q["confirmed"].as_i64()),
        (Some(11), Some(3))
    );
}
