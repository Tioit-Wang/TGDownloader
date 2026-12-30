use super::*;
use std::collections::HashSet;

/// Inclusive *scanned message* bounds from the unfiltered history adapter. Never infer from filtered hits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Span {
    pub lo: i32,
    pub hi: i32,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Progress {
    pub covered: Vec<Span>,
    pub gaps: Vec<Span>,
    pub next: Option<i32>,
    pub rows: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Page {
    pub account: i64,
    pub peer: i64,
    /// None for a fresh head. Otherwise the inclusive next unscanned message returned by Progress.
    pub cursor: Option<i32>,
    pub scanned: Span,
    pub resources: Vec<Resource>,
}
fn progress(db: &Connection, id: i64) -> Result<Progress> {
    fn spans(db: &Connection, sql: &str, id: i64) -> Result<Vec<Span>> {
        let mut q = db.prepare(sql)?;
        Ok(q.query_map([id], |r| {
            Ok(Span {
                lo: r.get(0)?,
                hi: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
    }
    let covered = spans(
        db,
        "SELECT lo,hi FROM catalog_ranges WHERE scope=? ORDER BY lo DESC",
        id,
    )?;
    let gaps = spans(
        db,
        "SELECT lo,hi FROM catalog_gaps WHERE scope=? ORDER BY lo DESC",
        id,
    )?;
    let next = gaps
        .first()
        .map(|s| s.hi)
        .or_else(|| covered.last().map(|s| s.lo - 1).filter(|&n| n > 0));
    let rows = db.query_row(
        "SELECT count(*) FROM catalog_items WHERE scope=?",
        [id],
        |r| r.get(0),
    )?;
    Ok(Progress {
        covered,
        gaps,
        next,
        rows,
    })
}
pub(super) fn save(
    tx: &Connection,
    id: i64,
    mut r: Resource,
    row: Option<serde_json::Value>,
) -> Result<()> {
    let mut sources = HashSet::new();
    if r.key.item < 0
        || r.version.trim().is_empty()
        || r.origin.is_empty()
        || r.sources.is_empty()
        || r.sources
            .iter()
            .any(|s| s.source.trim().is_empty() || !sources.insert(&s.source))
    {
        return Err(Error::StalePage);
    }
    let Some(previous) = versions::resolve(tx, id, &mut r, row.as_ref())? else {
        return Ok(());
    };
    let rid:i64=tx.query_row("INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote)
        VALUES(?,?,?,?,?,?,?,?,'normal') ON CONFLICT(scope,message,item) DO UPDATE SET
        published=excluded.published,kind=excluded.kind,title=excluded.title,origin=excluded.origin,
        remote=CASE WHEN current_version<>excluded.current_version THEN 'replaced' ELSE 'normal' END,
        current_version=excluded.current_version RETURNING id",params![id,r.key.message,r.key.item,r.published,label(&r.kind),r.title,r.origin,r.version],|row|row.get(0))?;
    tx.execute(
        "INSERT INTO catalog_versions(resource,version) VALUES(?,?) ON CONFLICT DO NOTHING",
        params![rid, r.version],
    )?;
    for s in r.sources {
        tx.execute("INSERT INTO catalog_sources VALUES(?,?,?,?) ON CONFLICT(resource,version,source) DO UPDATE SET quality=excluded.quality",params![rid,r.version,s.source,s.quality])?;
    }
    if let Some(old) = previous.filter(|old| old != &r.version) {
        tx.execute(
            "INSERT INTO catalog_replacements(resource,version,previous) VALUES(?,?,?)",
            params![rid, r.version, old],
        )?;
    }
    if let Some(row) = row {
        tx.execute("INSERT INTO catalog_display(resource,version,metadata) VALUES(?,?,?) ON CONFLICT(resource,version) DO UPDATE SET metadata=excluded.metadata",params![rid,r.version,row.to_string()])?;
    }
    Ok(())
}
impl Store {
    pub fn catalog_progress(&self, t: Ticket) -> Result<Progress> {
        self.call(move |db| progress(db, scope(db, t)?.0))
    }
    /// Only successful, unfiltered scans may commit. A transport empty page has no scanned bounds.
    pub fn catalog_commit(&self, t: Ticket, page: Page) -> Result<Ticket> {
        self.catalog_commit_preview(t, page, Vec::new())
    }
    pub(crate) fn catalog_commit_preview(
        &self,
        t: Ticket,
        page: Page,
        rows: Vec<serde_json::Value>,
    ) -> Result<Ticket> {
        self.commit_catalog_interval(t, page, rows, None)
    }

    // A date seek is neither a new head nor the gap continuation. Only this
    // verified path may contribute a disjoint interval below the known head.
    pub(crate) fn catalog_commit_nearby(
        &self,
        t: Ticket,
        page: Page,
        rows: Vec<serde_json::Value>,
        grant: (i64, i64, Option<String>),
    ) -> Result<Ticket> {
        self.commit_catalog_interval(t, page, rows, Some(grant))
    }

    fn commit_catalog_interval(
        &self,
        t: Ticket,
        page: Page,
        rows: Vec<serde_json::Value>,
        grant: Option<(i64, i64, Option<String>)>,
    ) -> Result<Ticket> {
        self.call(move|db|{
            let tx=db.transaction()?;let (id,_)=scope(&tx,t)?;
            if page.account!=t.account{return Err(Error::WrongAccount)}
            let Span{lo,hi}=page.scanned;
            if page.peer!=t.peer || lo<1 || hi<lo{return Err(Error::StalePage)}
            let before=progress(&tx,id)?;
            if let Some((generation,revision,visit))=grant {
                if page.cursor.is_some() || !tx.prepare("SELECT 1 FROM tracked_groups CROSS JOIN login_generation WHERE account=? AND peer=? AND generation=? AND revision=? AND permission='allowed' AND (removed_at IS NOT NULL)=? AND (SELECT count(*) FROM active_accounts)=1")?.exists(params![t.account,t.peer,generation,revision,visit.is_some()])? {return Err(Error::StalePage)}
                if let Some(token)=visit && !tx.prepare("SELECT 1 FROM temp.front_visit WHERE account=? AND peer=? AND generation=? AND revision=? AND epoch=? AND token=?")?.exists(params![t.account,t.peer,generation,revision,t.epoch,token])? {return Err(Error::StalePage)}
            } else {
                match page.cursor {
                    Some(c) if Some(c)!=before.next || hi!=c=>return Err(Error::StalePage),
                    None if before.covered.first().is_some_and(|s|hi<s.hi)=>return Err(Error::StalePage),
                    _=>{}
                }
            }
            let mut seen=HashSet::new();
            let mut display=std::collections::HashMap::new();
            for row in rows {
                let message=row["message_id"].as_i64().and_then(|n|i32::try_from(n).ok()).ok_or(Error::StalePage)?;
                if row["peer"]!=t.peer.to_string() || display.insert(Key{message,item:0},row).is_some(){return Err(Error::StalePage)}
            }
            for r in page.resources {
                if !(lo..=hi).contains(&r.key.message) || !seen.insert(r.key){return Err(Error::StalePage)}
                let row=display.remove(&r.key);
                save(&tx,id,r,row)?;
            }
            if !display.is_empty(){return Err(Error::StalePage)}
            // Use i64 arithmetic in SQLite to avoid i32::MAX + 1. All touching ranges coalesce atomically.
            let bounds=params![id,lo,hi];
            let merged:(i32,i32)=tx.query_row("SELECT min(?2,coalesce(min(lo),?2)),max(?3,coalesce(max(hi),?3)) FROM catalog_ranges WHERE scope=?1 AND hi>=?2-1 AND lo<=?3+1",bounds,|r|Ok((r.get(0)?,r.get(1)?)))?;
            tx.execute("DELETE FROM catalog_ranges WHERE scope=?1 AND hi>=?2-1 AND lo<=?3+1",bounds)?;
            tx.execute("INSERT INTO catalog_ranges VALUES(?,?,?)",params![id,merged.0,merged.1])?;
            let next=advance(&tx,id,t)?;tx.commit()?;Ok(next)
        })
    }
}
