use super::*;

// A retry/resume keeps the request. A new allocation on a tombstone does not.
pub(crate) const INTENT_SCHEMA: &str = "
ALTER TABLE tasks ADD COLUMN save_copy INTEGER NOT NULL DEFAULT 0 CHECK(save_copy IN (0,1));
CREATE TRIGGER reset_copy_intent AFTER UPDATE OF path_slot ON tasks
 WHEN NEW.state='waiting' AND OLD.save_copy=1 BEGIN
 UPDATE tasks SET save_copy=0 WHERE rowid=NEW.rowid;
END;";

impl Store {
    /// For validated manual previews only. Never mutate an already queued or
    /// completed row on a duplicate click, even within the same selection.
    pub fn enqueue_manual(
        &self,
        account: i64,
        root: String,
        rows: Vec<Value>,
        save_copy: bool,
    ) -> Result<usize> {
        if !save_copy {
            return self.enqueue(account, root, rows);
        }
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut inserted = 0;
            for row in rows {
                let peer = row["peer"].as_str().ok_or(Error::StalePage)?.to_owned();
                let message = row["message_id"].as_i64().ok_or(Error::StalePage)?;
                let media = row["media_id"].as_str().ok_or(Error::StalePage)?.to_owned();
                if Self::insert_rows(&tx, account, &root, vec![row])? == 0 {
                    continue;
                }
                if tx.execute(
                    "UPDATE tasks SET save_copy=1 WHERE account=? AND root=? AND peer=?
                    AND message=? AND media=? AND state='waiting' AND path_slot IS NOT NULL
                    AND account IN (SELECT id FROM active_accounts)",
                    params![account, root, peer, message, media],
                )? != 1
                {
                    return Err(Error::StalePage);
                }
                inserted += 1;
            }
            tx.commit()?;
            Ok(inserted)
        })
    }
}

/// A path is not free just because the receipts table has lost an edge.
/// Check all accounts under the same writer reservation as the new binding.
pub(crate) fn reserved(db: &Connection, path: &str) -> Result<bool> {
    use crate::links::download::remove::edges::References;
    if !References::read(db)?.at(path).is_empty() {
        return Ok(true);
    }
    // Detached entities are not references, but must never be adopted or
    // rolled back as newly allocated output, even after the final detach.
    Ok(db
        .prepare_cached(
            "SELECT 1 FROM sharing_entities WHERE path=?1 COLLATE NOCASE
             UNION ALL SELECT 1 FROM file_owners WHERE path=?1 COLLATE NOCASE",
        )?
        .exists([path])?)
}
