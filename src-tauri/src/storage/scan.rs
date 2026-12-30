use super::*;
use serde_json::Value;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub cursor: i32,
    pub seen: i64,
    pub pages: i64,
    pub done: bool,
}
pub struct Page {
    pub next: Option<i32>,
    pub rows: Vec<Value>,
    pub skipped: Vec<(i32, String)>,
}
fn read(db: &Connection, s: &Stream) -> Result<Progress> {
    let state=db.query_row("SELECT c.cursor,p.seen,p.pages,p.done FROM scans c JOIN scan_progress p USING(account,peer,scope,lane) WHERE c.account=? AND c.peer=? AND c.scope=? AND c.lane=?",params![s.account,s.peer,s.scope,s.lane()],|r|Ok(Progress{cursor:r.get(0)?,seen:r.get(1)?,pages:r.get(2)?,done:r.get(3)?})).optional()?;
    if state.is_none() && cursor(db, s)?.is_some() {
        return Err(Error::StalePage);
    }
    Ok(state.unwrap_or_default())
}
impl Store {
    pub(crate) fn scan_anchor(&self, s: Stream, now: i64) -> Result<i64> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute("INSERT INTO scan_anchors VALUES(?,?,?,?) ON CONFLICT(account,peer,scope) DO NOTHING",params![s.account,s.peer,s.scope,now])?;
            let anchor=tx.query_row("SELECT anchor FROM scan_anchors WHERE account=? AND peer=? AND scope=?",params![s.account,s.peer,s.scope],|r|r.get(0))?;
            tx.commit()?;
            Ok(anchor)
        })
    }
    pub fn scan_progress(&self, s: Stream) -> Result<Progress> {
        self.call(move |db| read(db, &s))
    }
    pub fn save_scan(
        &self,
        s: Stream,
        root: String,
        expected: Progress,
        page: Page,
    ) -> Result<(Progress, usize)> {
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if expected.done || read(&tx,&s)?!=expected || page.next.is_some_and(|n|n<=0||n==expected.cursor) || root.is_empty(){return Err(Error::StalePage)}
            let peer=s.peer.to_string();
            let mut ids=std::collections::HashSet::new();
            for row in &page.rows {
                let message=row["message_id"].as_i64().and_then(|v|i32::try_from(v).ok()).ok_or(Error::StalePage)?;
                if message<=0 || row["peer"]!=peer || !ids.insert(message){return Err(Error::StalePage)}
            }
            let added=Self::insert_from(&tx,s.account,&root,page.rows,"history",None)?;
            for (id,reason) in page.skipped {
                if reason.is_empty() || !ids.insert(id){return Err(Error::StalePage)}
                tx.execute("INSERT INTO scan_skips VALUES(?,?,?,?,?,?) ON CONFLICT(account,peer,scope,lane,message) DO UPDATE SET reason=excluded.reason",params![s.account,s.peer,s.scope,s.lane(),id,reason])?;
            }
            let count=ids.len()-usize::from(ids.contains(&0));
            if count>32{return Err(Error::StalePage)}
            if s.incremental && (page.next.is_some_and(|n|n<=expected.cursor || ids.iter().any(|&id|id!=0 && (id<expected.cursor || id>=n))) || (page.next.is_none() && count!=0)){return Err(Error::StalePage)}
            let progress=Progress{cursor:page.next.unwrap_or(expected.cursor),pages:expected.pages+1,seen:expected.seen+count as i64,done:!s.incremental && page.next.is_none()};
            tx.execute("INSERT INTO scans VALUES(?,?,?,?,?) ON CONFLICT(account,peer,scope,lane) DO UPDATE SET cursor=excluded.cursor",params![s.account,s.peer,s.scope,s.lane(),progress.cursor])?;
            tx.execute("INSERT INTO scan_progress VALUES(?,?,?,?,?,?,?) ON CONFLICT(account,peer,scope,lane) DO UPDATE SET seen=excluded.seen,pages=excluded.pages,done=excluded.done",params![s.account,s.peer,s.scope,s.lane(),progress.seen,progress.pages,progress.done])?;
            tx.commit()?; Ok((progress,added))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn setup() -> (tempfile::TempDir, Store, Stream) {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        (
            dir,
            db,
            Stream {
                account: 1,
                peer: -12,
                scope: "test".into(),
                incremental: false,
            },
        )
    }
    fn page() -> Page {
        Page {
            next: Some(8),
            rows: vec![
                json!({"peer":"-12","message_id":10,"media_id":"photo:1","size":3,"path":"-12/10.jpg"}),
            ],
            skipped: vec![(8, "受保护".into())],
        }
    }
    #[test]
    fn rollback_includes_tasks_skips_and_cursor() {
        let (_dir, db, s) = setup();
        let mut bad = page();
        bad.skipped.push((10, "重复".into()));
        assert!(
            db.save_scan(s.clone(), "root".into(), Progress::default(), bad)
                .is_err()
        );
        assert_eq!(db.task_count(1).unwrap(), 0);
        assert_eq!(db.position(s.clone()).unwrap(), None);
        assert_eq!(
            db.call(
                |c| Ok(c.query_row("SELECT count(*) FROM scan_skips", [], |r| r
                    .get::<_, i64>(0))?)
            )
            .unwrap(),
            0
        );
        let (state, n) = db
            .save_scan(s.clone(), "root".into(), Progress::default(), page())
            .unwrap();
        assert_eq!(n, 1);
        assert_eq!(state.seen, 2);
        assert!(
            db.save_scan(s.clone(), "root".into(), Progress::default(), page())
                .is_err()
        );
        assert_eq!(db.scan_progress(s).unwrap(), state);
    }
    #[test]
    fn reopen_sparse_page_and_terminal_are_distinct() {
        let (dir, db, s) = setup();
        let (old, _) = db
            .save_scan(s.clone(), "root".into(), Progress::default(), page())
            .unwrap();
        drop(db);
        let db = Store::open(&dir.path().join("tasks.db")).unwrap();
        assert_eq!(db.scan_progress(s.clone()).unwrap(), old);
        assert_eq!(
            db.call(|c| Ok(c.query_row(
                "SELECT reason FROM scan_skips WHERE message=8",
                [],
                |r| r.get::<_, String>(0)
            )?))
            .unwrap(),
            "受保护"
        );
        for other in [
            Stream {
                incremental: true,
                ..s.clone()
            },
            Stream {
                scope: "other".into(),
                ..s.clone()
            },
            Stream {
                peer: -13,
                ..s.clone()
            },
        ] {
            assert_eq!(db.scan_progress(other).unwrap(), Progress::default());
        }
        let empty = |next| Page {
            next,
            rows: vec![],
            skipped: vec![],
        };
        let (p, _) = db
            .save_scan(s.clone(), "root".into(), old, empty(Some(3)))
            .unwrap();
        assert_eq!(p.cursor, 3);
        assert!(!p.done);
        assert_eq!(p.seen, 2);
        let (end, _) = db
            .save_scan(s.clone(), "root".into(), p, empty(None))
            .unwrap();
        assert!(end.done);
        assert_eq!(end.pages, 3);
        assert!(db.save_scan(s, "root".into(), end, empty(None)).is_err());
        assert_eq!(
            db.claim_next(1, "root".into()).unwrap().unwrap().row["message_id"],
            10
        );
    }
}
