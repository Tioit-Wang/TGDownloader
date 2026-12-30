use super::{Error, Result, Store, Ticket, params, scope};
use serde_json::Value;

impl Store {
    /// A count is advisory metadata, not a page commit. Use the fences captured
    /// before the request; never refresh them to make a late response fit.
    pub(crate) fn record_estimate(
        &self,
        ticket: Ticket,
        generation: i64,
        revision: i64,
        reply: Value,
    ) -> Result<()> {
        let fields = reply.as_object().ok_or(Error::StalePage)?;
        if fields.len() != 2 || ticket.peer >= 0 || reply["peer"] != ticket.peer.to_string() {
            return Err(Error::StalePage);
        }
        // Missing is malformed, whereas explicit null withdraws an old count.
        let estimate = match fields.get("estimate") {
            Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_i64()
                    .filter(|n| (0..=i64::from(i32::MAX)).contains(n))
                    .ok_or(Error::StalePage)?,
            ),
            None => return Err(Error::StalePage),
        };
        self.call(move |db| {
            let tx = db.transaction()?;
            scope(&tx, ticket)?;
            let changed = tx.execute(
                "UPDATE tracked_groups SET dialog=CASE WHEN ?1 IS NULL
                    THEN json_remove(dialog,'$.resourceCount')
                    ELSE json_set(dialog,'$.resourceCount',?1) END
                 WHERE account=?2 AND peer=?3 AND revision=?4 AND removed_at IS NULL
                   AND permission='allowed' AND json_type(dialog)='object'
                   AND (SELECT count(*) FROM active_accounts)=1
                   AND (SELECT generation FROM login_generation)=?5
                   AND NOT EXISTS(SELECT 1 FROM platform_wait WHERE account=?2 AND until_time>unixepoch())",
                params![estimate, ticket.account, ticket.peer, revision, generation],
            )?;
            if changed != 1 {
                return Err(Error::StalePage);
            }
            tx.commit()?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests;
