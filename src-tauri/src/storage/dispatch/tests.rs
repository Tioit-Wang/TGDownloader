use super::*;
use crate::storage::catalog::{Key, Kind, Resource, Source, Span};
use Work::*;
fn fixture() -> (tempfile::TempDir, Store, Dispatcher, Instant) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    sql(
        &db,
        "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',1),(1,-2,'{}',2),(1,-3,'{}',3); INSERT INTO tracking_grants(account,peer,enabled) VALUES(1,-1,1)",
    );
    let now = Instant::now();
    let mut d = Dispatcher::new(now);
    d.signal(&db, 1, 2, Signal::Activity, now).unwrap();
    (dir, db, d, now)
}
fn sql(db: &Store, s: &'static str) {
    db.call(move |c| {
        c.execute_batch(s)?;
        Ok(())
    })
    .unwrap();
}
fn take(d: &mut Dispatcher, db: &Store, n: Instant) -> Option<Lease> {
    d.claim(db, n, |_, _| true).unwrap()
}
fn page(l: &Lease, lo: i32, hi: i32) -> Page {
    Page {
        account: 1,
        peer: l.ticket.peer,
        cursor: l.cursor,
        scanned: Span { lo, hi },
        resources: (lo..=hi)
            .map(|message| Resource {
                key: Key { message, item: 0 },
                published: (message % 2) as i64,
                kind: Kind::Audio,
                title: "fixture".into(),
                origin: "fixture".into(),
                version: "v1".into(),
                sources: vec![Source {
                    source: "pcm".into(),
                    quality: "8k".into(),
                }],
            })
            .collect(),
    }
}
fn commit(d: &mut Dispatcher, db: &Store, n: Instant, l: &Lease, lo: i32, hi: i32) -> Ticket {
    d.commit(db, l, page(l, lo, hi), vec![], 0, n).unwrap()
}
#[test]
fn clock_priorities_and_interruption() {
    let (_dir, db, mut d, t) = fixture();
    let at = |s| t + Duration::from_secs(s);
    for w in [History, SyncAll, Discovery, Water, Screen, Interact] {
        d.enqueue(&db, 1, 2, -1, w, t).unwrap();
    }
    d.enqueue(&db, 1, 2, -1, History, t).unwrap();
    let mut order = vec![];
    for _ in 0..5 {
        let l = take(&mut d, &db, at(59)).unwrap();
        order.push(l.work());
        d.abandon(&l);
    }
    assert_eq!(order, [Interact, Screen, Water, Discovery, SyncAll]);
    assert!(take(&mut d, &db, at(59)).is_none());
    let idle = take(&mut d, &db, at(60)).unwrap();
    assert_eq!(idle.work(), History);
    d.enqueue(&db, 1, 2, -2, IdleCover(1), at(60)).unwrap();
    d.enqueue(&db, 1, 2, -1, Interact, at(60)).unwrap();
    assert!(!d.current(&idle));
    assert_eq!(take(&mut d, &db, at(60)).unwrap().work(), Interact);
    assert!(d.queue.is_empty());
    assert!(
        d.commit(&db, &idle, page(&idle, 1, 3), vec![], 0, at(61))
            .is_err()
    );
    println!(
        "FIXTURE 59s={order:?}, P5 at 60s, click revoked id={}",
        idle.id()
    );
}
#[test]
fn delayed_large_and_stable_order() {
    let (_dir, db, mut d, t) = fixture();
    let n = t + Duration::from_secs(60);
    assert_eq!(d.signal(&db, 1, 2, Signal::Tick, n).unwrap().queued, 3);
    let big = take(&mut d, &db, n).unwrap();
    let a = take(&mut d, &db, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    assert_eq!((big.ticket.peer, a.ticket.peer), (-1, -2));
    assert_eq!(big.work(), First);
    commit(&mut d, &db, n, &a, 1, 2);
    let b = take(&mut d, &db, n).unwrap();
    assert_eq!(b.ticket.peer, -3);
    commit(&mut d, &db, n, &b, 1, 3);
    d.enqueue(&db, 1, 2, -1, Water, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    let ticket = commit(&mut d, &db, n, &big, 101, 124);
    let cards = db.catalog_list(ticket, None, None, 100).unwrap();
    assert_eq!(cards.len(), 24);
    assert!(
        cards
            .windows(2)
            .all(|x| (x[0].published, x[0].key.message) > (x[1].published, x[1].key.message))
    );
    d.cancel(-1);
    d.signal(&db, 1, 2, Signal::Tick, n).unwrap();
    let safe = take(&mut d, &db, n).unwrap();
    assert_eq!(safe.work(), Safe);
    commit(&mut d, &db, n, &safe, 25, 100);
    d.signal(&db, 1, 2, Signal::Tick, n).unwrap();
    assert_eq!(take(&mut d, &db, n).unwrap().work(), History);
    println!(
        "FIXTURE info_peak=2 single_peer=1 done=small1,small2,large stable=24 stages=First,Safe,History"
    );
}
#[test]
fn real_restart_and_wait() {
    let (dir, db, mut d, n) = fixture();
    d.enqueue(&db, 1, 2, -1, SyncAll, n).unwrap();
    let first = take(&mut d, &db, n).unwrap();
    commit(&mut d, &db, n, &first, 6, 10);
    let l = take(&mut d, &db, n).unwrap();
    assert_eq!(l.cursor, Some(5));
    d.cancel(-1);
    assert!(d.failed(&db, &l, Some(60), n).is_err());
    drop(db);
    let db = Store::open(&dir.path().join("tasks.db")).unwrap();
    let mut d = Dispatcher::new(n);
    d.enqueue(&db, 1, 2, -1, SyncAll, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    sql(&db, "UPDATE platform_wait SET until_time=unixepoch()-1");
    let next = take(&mut d, &db, n).unwrap();
    assert_eq!(next.cursor, Some(5));
    let t = commit(&mut d, &db, n, &next, 1, 5);
    assert!(
        d.commit(&db, &next, page(&next, 1, 5), vec![], 0, n)
            .is_err()
    );
    assert!(take(&mut d, &db, n).is_none());
    let p = db.catalog_progress(t).unwrap();
    assert_eq!((p.next, p.rows), (None, 10));
    assert_eq!(
        db.call(|c| Ok(c.query_row("SELECT count(*) FROM tasks", [], |r| r.get::<_, i64>(0))?))
            .unwrap(),
        0
    );
    println!(
        "FIXTURE cancel={} persisted_wait=true cursor=5 -> EOF rows=10 downloads=0",
        l.id()
    );
}
#[test]
fn grants_and_volume_gate() {
    let (_dir, db, mut d, n) = fixture();
    assert!(d.enqueue(&db, 1, 1, -1, Water, n).is_err());
    assert!(d.enqueue(&db, 1, 2, -2, Discovery, n).is_err());
    d.enqueue(&db, 1, 2, -1, Water, n).unwrap();
    assert!(d.claim(&db, n, |_, _| false).unwrap().is_none());
    let l = take(&mut d, &db, n).unwrap();
    sql(
        &db,
        "UPDATE tracked_groups SET permission='unknown' WHERE peer=-1;UPDATE tracked_groups SET removed_at=1 WHERE peer=-2;UPDATE tracked_groups SET permission='lost' WHERE peer=-3",
    );
    assert!(d.commit(&db, &l, page(&l, 1, 3), vec![], 0, n).is_err());
    assert_eq!(db.catalog_progress(l.ticket).unwrap().rows, 0);
    assert_eq!(
        d.signal(&db, 1, 2, Signal::Tick, n + Duration::from_secs(60))
            .unwrap()
            .queued,
        0
    );
}
#[test]
fn shared_peaks_backoff_recovery() {
    let (_dir, db, mut d, t) = fixture();
    let n = t + Duration::from_secs(60);
    for i in 0..12 {
        d.enqueue(&db, 1, 2, -1, Cover(i), n).unwrap();
    }
    let mut peak = vec![];
    for (expected, ms) in [(3, 100), (4, 2500), (2, 100)] {
        let mut ls = vec![];
        while let Some(l) = take(&mut d, &db, n) {
            ls.push(l);
        }
        peak.push(ls.len());
        assert_eq!(ls.len(), expected);
        for l in ls {
            d.finish(&db, &l, 128 * 1024, n + Duration::from_millis(ms))
                .unwrap();
        }
    }
    for _ in 0..3 {
        let l = take(&mut d, &db, n).unwrap();
        d.finish(&db, &l, 128 * 1024, n + Duration::from_millis(100))
            .unwrap();
    }
    assert_eq!(d.level, 1);
    for i in 0..3 {
        d.enqueue(&db, 1, 2, -2, IdleCover(i), n).unwrap();
    }
    let l = take(&mut d, &db, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    d.failed(&db, &l, None, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    d.enqueue(&db, 1, 2, -1, Updates, n).unwrap();
    let a = take(&mut d, &db, n).unwrap();
    assert_eq!(a.ticket.peer, -1);
    assert!(take(&mut d, &db, n + Duration::from_secs(1)).is_some());
    assert!(take(&mut d, &db, n + Duration::from_secs(1)).is_none());
    println!(
        "FIXTURE front={peak:?} latency_ms=100,2500,100 recovery_level=1 idle=1 mixed_peak=2 backoff_ms=1000"
    );
}

#[test]
fn continuous_rotation_and_old_dispatcher_fence() {
    let (_dir, db, mut d, t) = fixture();
    let n = t + Duration::from_secs(60);
    let mut peers = vec![];
    for _ in 0..6 {
        d.signal(&db, 1, 2, Signal::Tick, n).unwrap();
        let l = take(&mut d, &db, n).unwrap();
        peers.push(l.ticket.peer);
        let hi = l.cursor.unwrap_or(50);
        commit(&mut d, &db, n, &l, hi, hi);
    }
    assert_eq!(peers, [-1, -2, -3, -1, -2, -3]);
    d.signal(&db, 1, 2, Signal::Tick, n).unwrap();
    let old = take(&mut d, &db, n).unwrap();
    let mut fresh = Dispatcher::new(n);
    fresh.signal(&db, 1, 2, Signal::Activity, n).unwrap();
    let later = n + Duration::from_secs(60);
    fresh.signal(&db, 1, 2, Signal::Tick, later).unwrap();
    let current = take(&mut fresh, &db, later).unwrap();
    assert_eq!(current.ticket, old.ticket);
    assert!(!fresh.current(&old));
    fresh.abandon(&old);
    assert!(fresh.current(&current));
    println!(
        "FIXTURE two_rounds={peers:?} old={} fresh={}",
        old.id(),
        current.id()
    );
}

#[test]
fn fast_idle_and_in_transaction_revocation() {
    let (_dir, db, mut d, t) = fixture();
    let n = t + Duration::from_secs(60);
    for i in 0..6 {
        d.enqueue(&db, 1, 2, -1, IdleCover(i), n).unwrap();
    }
    for _ in 0..3 {
        let l = take(&mut d, &db, n).unwrap();
        d.finish(&db, &l, 131072, n + Duration::from_millis(100))
            .unwrap();
    }
    let a = take(&mut d, &db, n).unwrap();
    let b = take(&mut d, &db, n).unwrap();
    assert!(take(&mut d, &db, n).is_none());
    d.abandon(&a);
    d.abandon(&b);
    d.cancel(-1);
    d.enqueue(&db, 1, 2, -1, SyncAll, n).unwrap();
    let l = take(&mut d, &db, n).unwrap();
    sql(
        &db,
        "CREATE TEMP TRIGGER revoke_test AFTER INSERT ON catalog_ranges BEGIN UPDATE tracked_groups SET permission='lost'; END;",
    );
    assert!(d.commit(&db, &l, page(&l, 1, 2), vec![], 0, n).is_err());
    assert_eq!(db.catalog_progress(l.ticket).unwrap().rows, 0);
    println!("FIXTURE idle_peak=2 revoked_inside_tx=true rollback_rows=0");
}

mod playback;
