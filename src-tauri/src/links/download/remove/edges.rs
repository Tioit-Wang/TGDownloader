//! All accounts and roots participate in the veto, but no foreign row or path
//! is returned to the renderer. A repair path is evidence, never authority.
use crate::storage::Result;
use rusqlite::Connection;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Edge {
    Receipt(i64),
    Copy(i64),
    Orphan(String),
}

fn key(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.trim_start_matches("//?/").to_lowercase()
}

#[derive(Default)]
pub(crate) struct References(BTreeMap<String, BTreeSet<Edge>>);
impl References {
    pub(crate) fn at(&self, path: &str) -> BTreeSet<Edge> {
        self.0.get(&key(path)).cloned().unwrap_or_default()
    }
    pub(crate) fn read(c: &Connection) -> Result<Self> {
        // A completed task whose receipt was lost may still be recovered. Count
        // both stored paths, and the allocation when neither path survived.
        let mut stmt = c.prepare_cached(r#"
        WITH repairs AS (
            SELECT t.rowid id,t.account,t.peer,t.message,t.media,t.root,t.relative,t.receipt_path p,
              CASE WHEN json_valid(t.receipt_copy) THEN json_extract(t.receipt_copy,'$[0]') END q
            FROM tasks t WHERE t.state='completed'
        ), paths AS (
            SELECT id,account,peer,message,media,p path FROM repairs WHERE p IS NOT NULL
            UNION ALL SELECT id,account,peer,message,media,q FROM repairs WHERE q IS NOT NULL AND q IS NOT p
            UNION ALL SELECT id,account,peer,message,media,rtrim(root,'/\')||'/'||relative FROM repairs
              WHERE p IS NULL AND q IS NULL AND root IS NOT NULL AND relative IS NOT NULL
        )
        SELECT path,0,rowid FROM receipts
        UNION ALL SELECT path,1,copy_id FROM media_copies
        UNION ALL SELECT p.path,2,p.id FROM paths p WHERE NOT EXISTS (
          SELECT 1 FROM receipts r WHERE r.account=p.account AND r.peer=CAST(p.peer AS TEXT)
             AND r.message=p.message AND r.media=p.media AND r.path=p.path)
        UNION ALL SELECT b.path,3,b.rowid FROM sharing_bindings b WHERE NOT EXISTS (
          SELECT 1 FROM receipts r WHERE r.account=b.account AND r.peer=CAST(b.peer AS TEXT)
             AND r.message=b.message AND r.media=b.media AND r.path=b.path)
        UNION ALL SELECT rtrim(f.root,'/\')||'/'||f.relative,4,f.rowid FROM catalog_files f
          WHERE f.missing=0 AND NOT EXISTS (SELECT 1 FROM catalog_matched m WHERE m.resource=f.resource
             AND m.version=f.version AND m.source=f.source AND m.root=f.root AND m.relative=f.relative AND m.digest=f.digest)
        "#)?;
        let mut result = Self::default();
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let path: String = r.get(0)?;
            let id = r.get(2)?;
            let edge = match r.get::<_, i64>(1)? {
                0 => Edge::Receipt(id),
                1 => Edge::Copy(id),
                kind => Edge::Orphan(format!("{kind}:{id}")),
            };
            result.0.entry(key(&path)).or_default().insert(edge);
        }
        Ok(result)
    }
}
