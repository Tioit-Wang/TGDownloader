//! Telegram keeps unacknowledged updates. Persist only their identity, a binding
//! to the original request and non-sensitive execution settings, never chat text.
use super::*;
use rusqlite::{OptionalExtension, Transaction};
use sha2::{Digest, Sha256};

pub(crate) const PENDING_SCHEMA: &str = "CREATE TABLE bot_pending(
    account INTEGER NOT NULL REFERENCES accounts(id), bot INTEGER NOT NULL CHECK(bot>0),
    update_id INTEGER NOT NULL CHECK(update_id>=0), binding BLOB NOT NULL CHECK(length(binding)=32),
    quality TEXT NOT NULL CHECK(quality IN ('original','best','smallest','360','480','720','1080','1440','2160')),
    history_start INTEGER, incremental_start INTEGER, sync_run INTEGER,
    PRIMARY KEY(account,bot,update_id)) STRICT;";

#[derive(Clone)]
pub(crate) struct Pending {
    account: i64,
    bot: i64,
    update: i64,
    pub quality: String,
}
impl Pending {
    fn key(&self) -> [i64; 3] {
        [self.account, self.bot, self.update]
    }
    fn finish(&self, tx: &Transaction<'_>) -> Result<()> {
        if tx.execute(
            "DELETE FROM bot_pending WHERE account=? AND bot=? AND update_id=?",
            self.key(),
        )? != 1
        {
            return Err(Error::StalePage);
        }
        tx.execute("INSERT INTO bot_seen VALUES(?,?,?)", self.key())?;
        Ok(())
    }
}

impl Store {
    pub(crate) fn prepare_remote(
        &self,
        account: i64,
        bot: i64,
        root: &str,
        update: &Value,
        quality: String,
    ) -> Result<Option<Pending>> {
        let text = owner_text(account, update).ok_or(Error::WrongAccount)?;
        let id = update["update_id"]
            .as_i64()
            .filter(|id| *id >= 0)
            .ok_or(Error::StalePage)?;
        if bot <= 0 || root.is_empty() {
            return Err(Error::WrongAccount);
        }
        let binding = Sha256::new()
            .chain_update(root.as_bytes())
            .chain_update([0])
            .chain_update(text.as_bytes())
            .finalize()
            .to_vec();
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !tx.query_row("SELECT count(*)=1 AND min(id)=? FROM active_accounts", [account], |r| r.get::<_, bool>(0))? {
                return Err(Error::WrongAccount);
            }
            let key = [account, bot, id];
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM bot_seen WHERE account=? AND bot=? AND update_id=?)", key, |r| r.get::<_, bool>(0))? {
                return Ok(None);
            }
            tx.execute("INSERT INTO bot_pending(account,bot,update_id,binding,quality) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING", params![account, bot, id, binding, quality])?;
            // A different directory must not silently consume or redirect a replay.
            let quality = tx.query_row("SELECT quality FROM bot_pending WHERE account=? AND bot=? AND update_id=? AND binding=?", params![account, bot, id, binding], |r| r.get(0)).optional()?.ok_or(Error::StalePage)?;
            tx.commit()?;
            Ok(Some(Pending { account, bot, update: id, quality }))
        })
    }

    /// Also used after an explicit rejection. Successful link and subscription
    /// commands have already committed their marker with their last write.
    pub(crate) fn finish_remote(&self, pending: Pending) -> Result<()> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM bot_seen WHERE account=? AND bot=? AND update_id=?)",
                pending.key(),
                |r| r.get::<_, bool>(0),
            )? {
                pending.finish(&tx)?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub(crate) fn enqueue_remote(
        &self,
        pending: Pending,
        root: String,
        rows: Vec<Value>,
    ) -> Result<usize> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let added = Self::insert_from(&tx, pending.account, &root, rows, "bot", None)?;
            pending.finish(&tx)?;
            tx.commit()?;
            Ok(added)
        })
    }

    // save_scan already commits each cursor and its tasks atomically. Replaying
    // the same update must not give a partially finished scan a fresh page budget.
    pub(crate) fn remote_scan_start(
        &self,
        pending: Pending,
        incremental: bool,
        pages: i64,
    ) -> Result<i64> {
        self.call(move |db| {
            let column = if incremental { "incremental_start" } else { "history_start" };
            let sql = format!("UPDATE bot_pending SET {column}=coalesce({column},?4) WHERE account=?1 AND bot=?2 AND update_id=?3 RETURNING {column}");
            Ok(db.query_row(&sql, params![pending.account, pending.bot, pending.update, pages], |r| r.get(0))?)
        })
    }

    /// A retried /sync resumes its original run only if the subscription is
    /// unchanged. Startup may already have closed that run as interrupted.
    pub(crate) fn begin_remote_sync(
        &self,
        pending: Pending,
        id: i64,
        revision: i64,
        root: String,
    ) -> Result<(i64, String, Value)> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (peer, raw): (i64, String) = tx.query_row("SELECT peer,options FROM subscriptions WHERE account=? AND id=? AND revision=? AND root=? AND paused=0", params![pending.account, id, revision, root], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let options: Value = serde_json::from_str(&raw).map_err(|_| Error::StalePage)?;
            if options["mode"] == "all" { return Err(Error::StalePage); }
            let run: Option<i64> = tx.query_row("SELECT sync_run FROM bot_pending WHERE account=? AND bot=? AND update_id=?", pending.key(), |r| r.get(0))?;
            let run = if let Some(run) = run {
                if tx.execute("UPDATE sync_runs SET finished=NULL,result=NULL WHERE id=? AND subscription=? AND revision=?", [run, id, revision])? != 1 {
                    return Err(Error::StalePage);
                }
                run
            } else {
                tx.execute("INSERT INTO sync_runs(subscription,revision) VALUES(?,?)", [id, revision])?;
                let run = tx.last_insert_rowid();
                tx.execute("UPDATE bot_pending SET sync_run=?4 WHERE account=?1 AND bot=?2 AND update_id=?3", [pending.account, pending.bot, pending.update, run])?;
                run
            };
            tx.commit()?;
            Ok((run, peer.to_string(), options))
        })
    }

    pub(crate) fn end_remote_sync(
        &self,
        pending: Pending,
        run: i64,
        label: &'static str,
        added: usize,
    ) -> Result<()> {
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let added = i64::try_from(added).map_err(|_| Error::StalePage)?;
            if tx.execute("UPDATE sync_runs SET finished=unixepoch(),result=?5,added=?6 WHERE id=?4 AND finished IS NULL AND id=(SELECT sync_run FROM bot_pending WHERE account=?1 AND bot=?2 AND update_id=?3)", params![pending.account, pending.bot, pending.update, run, label, added])? != 1 {
                return Err(Error::StalePage);
            }
            pending.finish(&tx)?;
            tx.commit()?;
            Ok(())
        })
    }
}
