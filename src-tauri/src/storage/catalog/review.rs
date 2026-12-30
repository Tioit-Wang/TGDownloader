use super::*;

/// Only an explicit authoritative negative response maps to ConfirmedDeleted. No result is Unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Granted,
    Denied,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Finding {
    Present,
    ConfirmedDeleted,
    Replaced,
    Denied,
    Unknown,
}

fn review_keys(db: &Connection, id: i64, limit: u32) -> Result<Vec<(i64, Key)>> {
    let mut stmt=db.prepare("SELECT id,message,item FROM catalog_items WHERE scope=?1 AND id>(SELECT reviewed FROM catalog_groups WHERE id=?1) AND remote<>'deleted' ORDER BY id LIMIT ?2")?;
    Ok(stmt
        .query_map(params![id, limit], |r| {
            Ok((
                r.get(0)?,
                Key {
                    message: r.get(1)?,
                    item: r.get(2)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub(crate) enum Observation {
    Media(Resource, serde_json::Value),
    Unavailable(Remote),
}

// A response may arrive after a logout or a remove/restore round trip. Checking
// the caller's original grant and the page ticket must be part of the write.
fn review_scope(c: &Connection, t: Ticket, generation: i64, revision: i64) -> Result<i64> {
    let (id, _) = scope(c, t)?;
    if !c.prepare("SELECT 1 FROM tracked_groups,login_generation WHERE account=? AND peer=? AND generation=? AND revision=? AND removed_at IS NULL AND permission='allowed'")?.exists(params![t.account,t.peer,generation,revision])? {return Err(Error::StalePage)}
    Ok(id)
}

impl Store {
    pub(crate) fn check_tracked_page(
        &self,
        t: Ticket,
        generation: i64,
        revision: i64,
    ) -> Result<()> {
        self.call(move |c| {
            let tx = c.transaction()?;
            review_scope(&tx, t, generation, revision)?;
            Ok(())
        })
    }

    pub(crate) fn review_batch(
        &self,
        t: Ticket,
        generation: i64,
        revision: i64,
    ) -> Result<Vec<Key>> {
        self.call(move |c| {
            let tx = c.transaction()?;
            let id = review_scope(&tx, t, generation, revision)?;
            Ok(review_keys(&tx, id, 16)?
                .into_iter()
                .map(|(_, k)| k)
                .collect())
        })
    }
    pub(crate) fn apply_review(
        &self,
        t: Ticket,
        generation: i64,
        revision: i64,
        batch: Vec<(Key, Observation)>,
    ) -> Result<Ticket> {
        self.call(move|c|{
            let tx=c.transaction()?;
            let id=review_scope(&tx,t,generation,revision)?;
            let expected=review_keys(&tx,id,16)?;
            if expected.is_empty() || expected.len()!=batch.len(){return Err(Error::StalePage)}
            let mut last=0;
            for ((rid,key),(actual,observation)) in expected.into_iter().zip(batch){
                if actual!=key{return Err(Error::StalePage)}
                match observation {
                    Observation::Media(resource,row)=>{
                        if resource.key!=key || resource.origin!=t.peer.to_string() || row["peer"]!=resource.origin || row["message_id"]!=key.message || row["media_id"]!=resource.version {return Err(Error::StalePage)}
                        pages::save(&tx,id,resource,Some(row))?;
                    }
                    Observation::Unavailable(remote)=>{
                        tx.execute("UPDATE catalog_items SET remote=? WHERE scope=? AND id=?",params![label(&remote),id,rid])?;
                    }
                }
                last=rid;
            }
            tx.execute("UPDATE catalog_groups SET reviewed=CASE WHEN EXISTS(SELECT 1 FROM catalog_items WHERE scope=?1 AND id>?2 AND remote<>'deleted') THEN ?2 ELSE 0 END WHERE id=?1",params![id,last])?;
            let ticket=advance(&tx,id,t)?;tx.commit()?;Ok(ticket)
        })
    }
    /// Performs a fresh permission check before each remote operation, outside Store's connection worker.
    pub fn catalog_revisit<T>(
        &self,
        t: Ticket,
        permission: impl FnOnce(i64, i64) -> Access,
        fetch: impl FnOnce() -> T,
    ) -> Result<std::result::Result<T, Access>> {
        self.call(move |db| scope(db, t))?;
        let access = permission(t.account, t.peer);
        if access != Access::Granted {
            return Ok(Err(access));
        }
        self.call(move |db| scope(db, t))?;
        Ok(Ok(fetch()))
    }
    /// Round-robin bounded historical recheck. Keep its checkpoint independent of browsing ranges.
    pub fn catalog_review(
        &self,
        t: Ticket,
        limit: u32,
        mut permission: impl FnMut(i64, i64) -> Access,
        mut probe: impl FnMut(Key) -> Finding,
    ) -> Result<(Ticket, usize)> {
        if !(1..=500).contains(&limit) {
            return Err(Error::StalePage);
        }
        let keys = self.call(move |db| review_keys(db, scope(db, t)?.0, limit))?;
        let mut findings = Vec::new();
        for (rid, key) in keys {
            let remote = match self.catalog_revisit(t, &mut permission, || probe(key))? {
                Ok(Finding::Present) => Remote::Normal,
                Ok(Finding::ConfirmedDeleted) => Remote::Deleted,
                Ok(Finding::Replaced) => Remote::Replaced,
                Err(Access::Denied) | Ok(Finding::Denied) => Remote::Denied,
                _ => Remote::Unknown,
            };
            findings.push((rid, remote));
        }
        self.call(move|db|{
            let tx=db.transaction()?;let (id,_)=scope(&tx,t)?;
            for (rid,remote) in &findings {
                tx.execute("UPDATE catalog_items SET remote=? WHERE id=? AND scope=?",params![label(remote),rid,id])?;
            }
            let last=findings.last().map_or(0,|f|f.0);
            tx.execute("UPDATE catalog_groups SET reviewed=CASE WHEN EXISTS(SELECT 1 FROM catalog_items WHERE scope=?1 AND id>?2 AND remote<>'deleted') THEN ?2 ELSE 0 END WHERE id=?1",params![id,last])?;
            let ticket=advance(&tx,id,t)?;tx.commit()?;Ok((ticket,findings.len()))
        })
    }
}
