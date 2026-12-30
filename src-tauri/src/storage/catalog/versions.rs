//! Immutable content identities, mutable per-version sources and replacement events.
use super::*;

pub(crate) const SCHEMA: &str = "
CREATE TABLE catalog_replacements(
 id INTEGER PRIMARY KEY, resource INTEGER NOT NULL, version TEXT NOT NULL,
 previous TEXT NOT NULL, UNIQUE(resource,version),
 FOREIGN KEY(resource,version) REFERENCES catalog_versions(resource,version),
 FOREIGN KEY(resource,previous) REFERENCES catalog_versions(resource,version)
) STRICT;
CREATE TABLE catalog_replacement_policy(
 scope INTEGER PRIMARY KEY REFERENCES catalog_groups(id), after_event INTEGER NOT NULL
) STRICT;
";

// Bare catalog_commit supplies an explicit content key. Intake and review instead
// supply the *current primary source*; changing that source needn't change content.
// None skips a stale observation without discarding unrelated rows on the page.
pub(super) fn resolve(
    db: &Connection,
    scope: i64,
    r: &mut Resource,
    row: Option<&serde_json::Value>,
) -> Result<Option<Option<String>>> {
    if let Some(row) = row {
        if row["media_id"] != r.version
            || row["peer"] != r.origin
            || !r.sources.iter().any(|s| s.source == r.version)
        {
            return Err(Error::StalePage);
        }
    }
    let current=db.query_row("SELECT i.id,i.current_version,json_extract(d.metadata,'$.edit_date') FROM catalog_items i LEFT JOIN catalog_display d ON d.resource=i.id AND d.version=i.current_version WHERE scope=? AND message=? AND item=?",params![scope,r.key.message,r.key.item],|q|Ok((q.get::<_,i64>(0)?,q.get::<_,String>(1)?,q.get::<_,Option<i64>>(2)?))).optional()?;
    let Some((rid, version, edited)) = current else {
        return Ok(Some(None));
    };
    if let Some(row) = row {
        if edited.is_some_and(|n| n > row["edit_date"].as_i64().unwrap_or(0)) {
            return Ok(None);
        }
        let mut query =
            db.prepare_cached("SELECT version FROM catalog_sources WHERE resource=? AND source=?")?;
        let (mut same, mut old) = (false, false);
        for source in &r.sources {
            for owner in query.query_map(params![rid, source.source], |q| q.get::<_, String>(0))? {
                if owner? == version {
                    same = true
                } else {
                    old = true
                }
            }
        }
        if old {
            // Conflicting identity evidence: retain both snapshots and require review.
            if same {
                db.execute("UPDATE catalog_items SET remote='unknown' WHERE id=? AND remote IN ('normal','replaced')",[rid])?;
            }
            return Ok(None);
        }
        if same {
            r.version = version.clone()
        }
    }
    if r.version != version
        && db
            .prepare_cached("SELECT 1 FROM catalog_versions WHERE resource=? AND version=?")?
            .exists(params![rid, r.version])?
    {
        return Ok(None);
    }
    Ok(Some(Some(version)))
}

/// Latest first, with local availability scoped to the selected directory. Do
/// not expose a filesystem path or mint a playback lease merely to show a menu.
pub(super) fn history(
    db: &Connection,
    scope: i64,
    root: &str,
    card: &Card,
    current: &serde_json::Value,
) -> Result<Vec<serde_json::Value>> {
    use serde_json::{Value, json};
    let mut q=db.prepare_cached("SELECT v.version,v.created,d.metadata,s.source,s.quality,
        CASE WHEN f.missing=0 THEN 'available' WHEN f.missing=1 THEN 'missing'
        WHEN EXISTS(SELECT 1 FROM catalog_files x WHERE x.resource=s.resource AND x.version=s.version AND x.source=s.source) THEN 'otherDirectory' ELSE 'none' END,
        (SELECT local_id FROM catalog_matched m WHERE m.resource=f.resource AND m.version=f.version AND m.source=f.source AND m.root=f.root AND m.relative=f.relative AND m.digest=f.digest AND f.missing=0)
        FROM catalog_items i JOIN catalog_versions v ON v.resource=i.id
        JOIN catalog_sources s USING(resource,version) LEFT JOIN catalog_display d USING(resource,version)
        LEFT JOIN catalog_files f ON f.resource=s.resource AND f.version=s.version AND f.source=s.source AND f.root=?
        WHERE i.scope=? AND i.message=? AND i.item=?
        ORDER BY v.version=i.current_version DESC,v.rowid DESC,s.source=json_extract(d.metadata,'$.media_id') DESC,s.source")?;
    let mut rows = q.query(params![root, scope, card.key.message, card.key.item])?;
    let mut history = Vec::<Value>::new();
    while let Some(r) = rows.next()? {
        let version: String = r.get(0)?;
        if history.last().is_none_or(|v| v["version"] != version) {
            let mut row: Value = match r.get::<_, Option<String>>(2)? {
                Some(s) => serde_json::from_str(&s).map_err(|_| Error::StalePage)?,
                None => json!({"media_id":version,"downloadBlocked":"缺少远端信息"}),
            };
            row["peer"] = current["peer"].clone();
            row["message_id"] = json!(card.key.message);
            row["line"] = current["line"].clone();
            history.push(
                json!({"version":version,"created":r.get::<_,i64>(1)?,"row":row,"qualities":[]}),
            );
        }
        history.last_mut().unwrap()["qualities"].as_array_mut().unwrap().push(json!({"source":r.get::<_,String>(3)?,"quality":r.get::<_,String>(4)?,"local":r.get::<_,String>(5)?,"localId":r.get::<_,Option<i64>>(6)?}));
    }
    Ok(history)
}

/// Trusted T4 matcher output (never IPC input). No player or manual selection.
#[derive(Clone, Debug)]
pub struct ReplacementCheck {
    pub generation: i64,
    pub tracking_revision: i64,
    pub grant_revision: i64,
    pub rule_source: Option<String>,
    pub dedup_cleared: bool,
}
#[derive(Clone, Debug)]
pub struct Replacement {
    pub id: i64,
    pub key: Key,
    pub previous: String,
    pub version: String,
}
impl Store {
    /// Watermark on opt-in, so browsing history while off cannot be replayed as new work.
    pub fn set_replacement_download(&self, t: Ticket, enabled: bool) -> Result<()> {
        self.call(move|db|{
            let tx=db.transaction()?;
            let (scope,_)=scope(&tx,t)?;
            if enabled {
                tx.execute("INSERT OR IGNORE INTO catalog_replacement_policy VALUES(?,(SELECT coalesce(max(id),0) FROM catalog_replacements))",[scope])?;
            }else{ tx.execute("DELETE FROM catalog_replacement_policy WHERE scope=?",[scope])?; }
            tx.commit()?;Ok(())
        })
    }
    pub fn replacement_download(&self, t: Ticket) -> Result<bool> {
        self.call(move |db| {
            let (scope, _) = scope(db, t)?;
            Ok(db
                .prepare("SELECT 1 FROM catalog_replacement_policy WHERE scope=?")?
                .exists([scope])?)
        })
    }
    /// Separate durable stream. A consumer checkpoints `id` with its decisions.
    pub fn replacement_events(&self, t: Ticket, after: i64) -> Result<Vec<Replacement>> {
        self.call(move|db|{
            let (scope,_)=scope(db,t)?;
            let mut q=db.prepare("SELECT e.id,i.message,i.item,e.previous,e.version FROM catalog_replacements e JOIN catalog_items i ON i.id=e.resource WHERE i.scope=? AND e.id>? ORDER BY e.id LIMIT 120")?;
            Ok(q.query_map(params![scope,after],|r|Ok(Replacement{id:r.get(0)?,key:Key{message:r.get(1)?,item:r.get(2)?},previous:r.get(3)?,version:r.get(4)?}))?.collect::<rusqlite::Result<_>>()?)
        })
    }
    /// Read-only candidate, not authorization to dispatch. T4 must key by event
    /// and recheck at claim; a stale ticket or superseded version cannot qualify.
    pub fn replacement_candidate(
        &self,
        t: Ticket,
        event: Replacement,
        check: ReplacementCheck,
    ) -> Result<Option<FileKey>> {
        self.call(move|db|{
            let tx=db.transaction()?;
            let (scope,_)=scope(&tx,t)?;
            let Some(source)=check.rule_source.filter(|_|check.dedup_cleared) else{return Ok(None)};
            let eligible=tx.prepare("SELECT 1 FROM catalog_items i JOIN catalog_replacements e ON e.resource=i.id AND e.version=i.current_version
                JOIN catalog_replacement_policy p ON p.scope=i.scope AND e.id>p.after_event
                JOIN catalog_groups g ON g.id=i.scope JOIN tracked_groups a USING(account,peer) JOIN tracking_grants b USING(account,peer)
                JOIN catalog_sources s ON s.resource=i.id AND s.version=e.version CROSS JOIN login_generation l
                WHERE i.scope=? AND i.message=? AND i.item=? AND e.id=? AND e.previous=? AND e.version=? AND s.source=?
                AND i.remote IN ('normal','replaced') AND a.permission='allowed' AND a.removed_at IS NULL
                AND b.enabled=1 AND l.generation=? AND a.revision=? AND b.revision=?
                AND NOT EXISTS(SELECT 1 FROM catalog_files f WHERE f.resource=i.id AND f.version=e.version AND f.source=s.source AND f.missing=0)")?.exists(params![scope,event.key.message,event.key.item,event.id,event.previous,event.version,source,check.generation,check.tracking_revision,check.grant_revision])?;
            Ok(eligible.then_some(FileKey{key:event.key,version:event.version,source}))
        })
    }
}

#[cfg(test)]
mod tests;
