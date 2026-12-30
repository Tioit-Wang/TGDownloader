use super::*;
use serde_json::json;

struct Fixture {
    db: Store,
    jobs: Jobs,
    req: Request,
    fence: Fence,
    dir: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("tasks.db")).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        db.catalog_select_root(42, dir.path()).unwrap();
        db.call(|c| {
            // Login creates this table, Store::register alone does not.
            c.execute_batch("CREATE TABLE IF NOT EXISTS account_proxy(account INTEGER PRIMARY KEY REFERENCES accounts(id), port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)) STRICT;")?;
            c.execute(
                "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(42,-1,'{}',1)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let fence = Fence::read(&db, 42, -1).unwrap();
        fence
            .install(&db, 42, -1, crate::proxy::endpoint("").unwrap().port())
            .unwrap();
        let req = serde_json::from_value(
            json!({"action":"start","account":"42","root":dir.path(),"peer":"-1","proxy":""}),
        )
        .unwrap();
        Self {
            db,
            jobs: Jobs::default(),
            req,
            fence,
            dir,
        }
    }
    fn start(&self) -> String {
        self.jobs.start(&self.req).unwrap().token
    }
    fn status(&self, token: &str, action: Action) -> Result<Status> {
        self.jobs.control(&Request {
            token: Some(token.into()),
            action,
            ..self.req.clone()
        })
    }
    fn job<'a>(&'a self, token: &'a str) -> Job<'a> {
        Job {
            jobs: &self.jobs,
            token,
            db: &self.db,
            account: 42,
            peer: -1,
            fence: self.fence,
            canonical: self.dir.path().canonicalize().unwrap(),
            port: crate::proxy::endpoint("").unwrap().port(),
            check: &|| Ok(()),
        }
    }
    fn sql(&self, sql: &'static str) {
        self.db
            .call(move |c| {
                c.execute_batch(sql)?;
                Ok(())
            })
            .unwrap();
    }
    fn counts(&self) -> (i64, i64) {
        self.db
            .call(|c| {
                Ok(c.query_row(
                    "SELECT (SELECT count(*) FROM catalog_display),(SELECT count(*) FROM tasks)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap()
    }
}
fn reply(request: Value, cursor: i32, lo: i32) -> Result<Value> {
    assert_eq!(request["method"], "history");
    assert_eq!(request["peer"], "-1");
    assert_eq!(request["page"]["cursor"], cursor);
    let items = (lo..lo + 2)
        .rev()
        .map(|id| {
            json!({"id":id,"date":id,"chat":{"id":"-1","protected":false},"protected":false,
        "media":{"kind":"video","mime":"video/mp4","id":format!("document:{id}"),"size":3}})
        })
        .collect::<Vec<_>>();
    Ok(json!({"items":items,"next_cursor":(lo>1).then_some(lo)}))
}

#[test]
fn wait_restart_and_complete_without_download() {
    let f = Fixture::new();
    let first = f.start();
    let job = f.job(&first);
    let bytes = job.page(|r| reply(r, 0, 3)).unwrap().unwrap();
    assert!(bytes > 6);
    let reason = job
        .page(|r| {
            assert_eq!(r["page"]["cursor"], 3);
            f.db.scan_wait(42, 60).unwrap();
            Err("平台等待")
        })
        .unwrap_err();
    f.jobs.stop(&first, reason, f.db.cooling(42).unwrap());
    let s = f.status(&first, Action::Cancel).unwrap();
    assert_eq!((s.state, s.pages, s.rows), (State::Cooling, 1, 2));
    let second = f.start();
    assert!(f.job(&second).page(|_| panic!("cooling")).is_err());
    f.status(&second, Action::Cancel).unwrap();
    f.sql("UPDATE platform_wait SET until_time=unixepoch()-1");
    let third = f.start();
    f.job(&third).page(|r| reply(r, 3, 1)).unwrap();
    let s = f.status(&third, Action::Status).unwrap();
    assert_eq!((s.state, s.pages, s.rows), (State::Complete, 1, 2));
    let last = f.start();
    assert_eq!(
        f.job(&last).page(|_| panic!("already complete")).unwrap(),
        None
    );
    assert_eq!(f.counts(), (4, 0));
    println!("FIXTURE P4 cursor=0→3→wait→3 complete display=4 tasks=0 bytes(first)={bytes}");
}

#[test]
fn in_flight_cancel_restart_fences_old_reply_and_control() {
    let f = Fixture::new();
    let old = f.start();
    let job = f.job(&old);
    job.page(|r| reply(r, 0, 3)).unwrap();
    std::thread::scope(|scope| {
        let (sent, recv) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let handle = scope.spawn(move || {
            job.page(|r| {
                sent.send(()).unwrap();
                wait.recv().unwrap();
                reply(r, 3, 1)
            })
        });
        recv.recv().unwrap();
        assert!(f.jobs.start(&f.req).is_err());
        assert!(
            f.jobs
                .control(&Request {
                    peer: "-2".into(),
                    token: Some(old.clone()),
                    action: Action::Cancel,
                    ..f.req.clone()
                })
                .is_err()
        );
        assert_eq!(
            f.status(&old, Action::Cancel).unwrap().state,
            State::Cancelled
        );
        let new = f.start();
        assert!(f.status(&old, Action::Cancel).is_err());
        release.send(()).unwrap();
        assert!(handle.join().unwrap().is_err());
        f.jobs.stop(&old, "late", false);
        assert_eq!(
            f.status(&new, Action::Status).unwrap().state,
            State::Running
        );
        assert_eq!(f.counts(), (2, 0));
        f.job(&new).page(|r| reply(r, 3, 1)).unwrap();
        assert_eq!(f.counts(), (4, 0));
        println!("FIXTURE P4 delayed old reply and cancel rejected, display=2→4, tasks=0");
    });
}

#[test]
fn permission_login_root_and_tracking_aba_reject_late_pages() {
    for sql in [
        "UPDATE tracked_groups SET permission='lost'",
        "UPDATE login_generation SET generation=generation+2",
        "UPDATE catalog_roots SET epoch=epoch+2",
        "UPDATE tracked_groups SET removed_at=1,revision=revision+1; UPDATE tracked_groups SET removed_at=NULL,revision=revision+1",
    ] {
        let f = Fixture::new();
        let token = f.start();
        let mut fetched = false;
        assert!(
            f.job(&token)
                .page(|r| {
                    fetched = true;
                    f.sql(sql);
                    reply(r, 0, 1)
                })
                .is_err()
        );
        assert!(fetched, "permission test must reach the in-flight mutation");
        assert_eq!(f.counts(), (0, 0));
        assert!(f.job(&token).page(|_| panic!("stale before send")).is_err());
    }
}

#[test]
fn transaction_guard_rolls_back_after_final_precheck() {
    let f = Fixture::new();
    let ticket = f.db.catalog_ticket(42, -1).unwrap();
    let raw = reply(Candidate::new(None).unwrap().request("-1"), 0, 1).unwrap();
    let (page, rows) = intake::scanned_page(ticket, raw, None).unwrap().unwrap();
    f.sql("UPDATE tracked_groups SET revision=revision+1");
    assert!(f.db.catalog_commit_preview(ticket, page, rows).is_err());
    assert!(f.db.catalog_progress(ticket).unwrap().covered.is_empty());
    assert_eq!(f.counts(), (0, 0));
}

#[test]
fn bare_empty_is_not_coverage_or_completion() {
    let f = Fixture::new();
    let token = f.start();
    let job = f.job(&token);
    let reason = job
        .page(|_| Ok(json!({"items":[],"next_cursor":null})))
        .unwrap_err();
    assert_eq!(reason, "历史页缺少扫描边界");
    f.jobs.stop(&token, reason, false);
    let s = f.status(&token, Action::Status).unwrap();
    assert_eq!((s.state, s.pages, s.rows), (State::Failed, 0, 0));
    assert_eq!(f.counts(), (0, 0));
}
