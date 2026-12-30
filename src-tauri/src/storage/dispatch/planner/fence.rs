use super::*;
use crate::storage::catalog::Span;
use Work::*;

fn sql(db: &Store, statement: &'static str) {
    db.call(move |c| {
        c.execute_batch(statement)?;
        Ok(())
    })
    .unwrap();
}

fn setup() -> (tempfile::TempDir, Store, Store, Dispatcher, Instant) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    sql(&db, "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',1),(1,-2,'{}',2);
        INSERT INTO tracking_grants(account,peer,enabled) VALUES(1,-1,1);
        INSERT INTO tracking_grant_scope SELECT account,-1,root,100,1,'inherit',0 FROM catalog_roots;
        INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-1,1,100);");
    let other = Store::open(&path).unwrap();
    let t = Instant::now();
    let mut d = Dispatcher::new(t);
    d.signal(&db, 1, 2, Signal::Activity, t).unwrap();
    (dir, db, other, d, t + Duration::from_secs(60))
}

fn toggle(db: &Store, action: &str) {
    let f = db.discovery_fence(1, -1).unwrap();
    let c = serde_json::from_value(serde_json::json!({"account":"1","peer":"-1","generation":2,"grantRevision":f.grant,"revision":f.revision,"action":action})).unwrap();
    let boundary = matches!(action, "pause" | "resumeCatchUp").then_some((f, 101));
    db.discovery_control(1, c, boundary).unwrap();
}
fn take(d: &mut Dispatcher, db: &Store, t: Instant, work: Work) -> Lease {
    d.enqueue(db, 1, 2, -1, work, t).unwrap();
    d.claim(db, t, |p, w| p == -1 && w == work)
        .unwrap()
        .unwrap()
}
fn commit(d: &mut Dispatcher, db: &Store, t: Instant, l: &Lease) -> Result<Ticket> {
    let hi = l.cursor().unwrap_or(10);
    let page = Page {
        account: 1,
        peer: -1,
        cursor: l.cursor(),
        scanned: Span { lo: hi, hi },
        resources: vec![],
    };
    d.commit(db, l, page, vec![], 0, t)
}

#[test]
fn pause_filters_plan_enqueue_and_preexisting_queue() {
    let (_dir, db, other, mut d, t) = setup();
    d.enqueue(&db, 1, 2, -1, History, t).unwrap();
    toggle(&other, "pauseIndex");
    assert!(db.index_paused(1, -1).unwrap());
    assert!(d.claim(&db, t, |_, _| true).unwrap().is_none());
    for w in [First, Safe, History, IdleCover(1), Fingerprint(1)] {
        assert!(d.enqueue(&db, 1, 2, -1, w, t).is_err());
    }
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, t).unwrap().queued, 1);
    assert_eq!(d.queue[0].peer, -2);
    toggle(&other, "resumeIndex");
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, t).unwrap().queued, 2);
}

#[test]
fn refresh_revokes_inflight_and_resume_only_allows_new_leases() {
    let (_dir, db, other, mut d, t) = setup();
    let l = take(&mut d, &db, t, History);
    toggle(&other, "pauseIndex");
    d.signal(&db, 1, 2, Signal::Tick, t).unwrap();
    assert!(!d.current(&l));
    toggle(&other, "resumeIndex");
    assert!(commit(&mut d, &db, t, &l).is_err());
    let fresh = take(&mut d, &db, t, History);
    commit(&mut d, &db, t, &fresh).unwrap();
}

#[test]
fn no_tick_late_finish_commit_and_retry_are_rejected() {
    for w in [IdleCover(2), History, Fingerprint(2)] {
        let (_dir, db, other, mut d, t) = setup();
        let l = take(&mut d, &db, t, w);
        toggle(&other, "pauseIndex");
        match w {
            History => assert!(commit(&mut d, &db, t, &l).is_err()),
            Fingerprint(_) => assert!(d.failed(&db, &l, None, t).is_err()),
            _ => assert!(d.finish(&db, &l, 0, t).is_err()),
        }
        assert!(d.queue.is_empty() && d.active.is_empty());
    }
}

#[test]
fn transaction_pause_rolls_back_even_empty_scan_and_removes_guard() {
    let (_dir, db, _other, mut d, t) = setup();
    let l = take(&mut d, &db, t, First);
    sql(
        &db,
        "CREATE TEMP TRIGGER race AFTER INSERT ON catalog_ranges BEGIN UPDATE discovery_state SET index_paused=1,revision=revision+1; END;",
    );
    assert!(commit(&mut d, &db, t, &l).is_err());
    assert!(db.catalog_progress(l.ticket()).unwrap().covered.is_empty());
    assert!(!db.index_paused(1, -1).unwrap());
    sql(&db, "DROP TRIGGER temp.race");
    let fresh = take(&mut d, &db, t, First);
    commit(&mut d, &db, t, &fresh).unwrap();
}

#[test]
fn independent_switches_and_active_priorities() {
    let (_dir, db, other, mut d, t) = setup();
    toggle(&other, "pauseIndex");
    for w in [
        Screen,
        Water,
        SyncAll,
        Discovery,
        Updates,
        Cover(3),
        Interact,
    ] {
        let l = take(&mut d, &db, t, w);
        if w.paging() {
            commit(&mut d, &db, t, &l).unwrap();
        } else {
            d.finish(&db, &l, 0, t).unwrap();
        }
    }
    toggle(&other, "pause");
    assert!(db.index_paused(1, -1).unwrap() && !db.discovery_fence(1, -1).unwrap().active());
    toggle(&other, "resumeIndex");
    assert!(!db.discovery_fence(1, -1).unwrap().active());
    let n = t + Duration::from_secs(60);
    let l = take(&mut d, &db, n, History);
    toggle(&other, "resumeCatchUp");
    commit(&mut d, &db, n, &l).unwrap();
}

#[test]
fn serialized_control_aba_without_tick_only_cancels_target_p5() {
    let (_dir, db, other, mut d, t) = setup();
    let old = take(&mut d, &db, t, IdleCover(1));
    let front = take(&mut d, &db, t, Cover(2));
    d.enqueue(&db, 1, 2, -1, History, t).unwrap();
    d.enqueue(&db, 1, 2, -2, First, t).unwrap();
    // Same exclusive access as links::discovery_control's SHARED section.
    for action in ["pauseIndex", "resumeIndex"] {
        toggle(&other, action);
        d.cancel_idle(1, -1);
    }
    assert!(!d.current(&old) && d.current(&front));
    assert_eq!(d.queue.len(), 1);
    assert_eq!(d.queue[0].peer, -2);
    assert!(d.finish(&db, &old, 0, t).is_err());
    d.finish(&db, &front, 0, t).unwrap();
    let fresh = take(&mut d, &db, t, IdleCover(1));
    d.finish(&db, &fresh, 0, t).unwrap();
}

#[test]
fn stale_grant_pause_never_blocks_tracking() {
    let (_dir, db, other, mut d, t) = setup();
    toggle(&other, "pauseIndex");
    sql(&other, "UPDATE tracking_grants SET revision=revision+1");
    assert!(!db.index_paused(1, -1).unwrap());
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, t).unwrap().queued, 2);
    let l = take(&mut d, &db, t, First);
    commit(&mut d, &db, t, &l).unwrap();
}

#[test]
fn batch_plan_preserves_holes_without_creating_tickets() {
    let (_dir, db, _other, mut d, t) = setup();
    sql(&db,"INSERT INTO catalog_groups(account,peer) VALUES(1,-1);
        INSERT INTO catalog_ranges SELECT id,1,3 FROM catalog_groups;
        INSERT INTO catalog_ranges SELECT id,7,9 FROM catalog_groups;
        CREATE TEMP TRIGGER no_plan_write BEFORE INSERT ON catalog_groups BEGIN SELECT RAISE(ABORT,'unexpected ticket'); END;");
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, t).unwrap().queued, 2);
    sql(&db, "DELETE FROM catalog_ranges WHERE lo=7");
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, t).unwrap().queued, 1);
    assert_eq!(d.queue[0].peer, -2);
}
