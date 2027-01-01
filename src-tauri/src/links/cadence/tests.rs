use super::*;
use crate::links::discovery::commit;
use serde_json::{Value, json};
pub(super) const S: Scope = Scope {
    account: 1,
    generation: 2,
    epoch: 1,
    port: 7890,
};
pub(super) fn group(peer: i64) -> Group {
    Group {
        peer,
        revision: 1,
        grant: None,
        removed: false,
        index_paused: false,
        gap: false,
    }
}
pub(super) fn focused(peer: i64) -> Focus {
    Focus {
        peer,
        visit: None,
        serial: 1,
        manual: false,
    }
}
#[test]
fn a1_three_clocks_and_duplicate_hints() {
    let mut clock = clock::Clock::default();
    let rows = vec![
        group(-1),
        Group {
            grant: Some(1),
            ..group(-2)
        },
        group(-3),
    ];
    let mut hits = [vec![], vec![], vec![]];
    for t in (0..=300_000).step_by(1_000) {
        clock.sync(S, rows.clone(), Some(focused(-1)));
        if t == 60_000 {
            for _ in 0..30 {
                clock.hint(-2);
                clock.hint(-3);
            }
        }
        while let Some(r) = clock.next(t, false, true, true) {
            hits[(-r.group.peer - 1) as usize].push(t / 1000);
            clock.finish(&r, t, Ok(Some(false)));
        }
    }
    assert_eq!(
        hits,
        [
            vec![0, 60, 120, 180, 240, 300],
            vec![0, 60, 120, 180, 240, 300],
            vec![0, 300]
        ]
    );
    clock.hint(-2);
    let r = clock.next(301_000, false, true, false).unwrap();
    assert_eq!(r.group.peer, -2);
    clock.finish(&r, 301_000, Ok(None));
    assert!(clock.next(301_499, false, true, true).is_none());
    assert!(clock.next(301_500, false, true, true).is_some());
    println!(
        "FIXTURE A1 seconds current/subscribed/ordinary={hits:?} periodic+30 hints=1 merged=30 busy retry=500ms"
    );
}
#[test]
fn a2_removed_manual_wait_leave_scope() {
    let mut clock = clock::Clock::default();
    let row = vec![Group {
        removed: true,
        ..group(-1)
    }];
    clock.sync(S, row.clone(), None);
    assert!(clock.next(0, false, true, true).is_none());
    clock.sync(S, row.clone(), Some(focused(-1)));
    assert!(clock.next(0, false, true, true).is_none());
    let mut f = Focus {
        visit: Some("synthetic".into()),
        ..focused(-1)
    };
    clock.sync(S, row.clone(), Some(f.clone()));
    let r = clock.next(1, false, true, true).unwrap();
    assert!(r.opening && !r.manual);
    clock.finish(&r, 1, Err(STALE));
    assert!(clock.next(15_000, false, true, true).is_none());
    f.manual = true;
    f.serial += 1;
    clock.sync(S, row.clone(), Some(f));
    assert!(clock.next(2, true, true, true).is_none());
    assert!(clock.next(2, false, true, true).unwrap().manual);
    clock.sync(S, row, None);
    assert!(clock.next(300_000, false, true, true).is_none());
    clock.sync(S, vec![group(-1)], None);
    let r = clock.next(3, false, true, true).unwrap();
    clock.finish(&r, 3, Ok(Some(false)));
    clock.sync(Scope { generation: 3, ..S }, vec![group(-1)], None);
    assert!(clock.next(4, false, true, true).is_some());
    println!(
        "FIXTURE A2 expanded=0 missing-visit=0 opened=1 cooldown=0 manual-priority=1 leave-retry=0 new-login=fresh"
    );
}
#[test]
fn a3_persist_all_masks_and_stop() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("policy.db");
    assert_eq!(
        bits(Store::open(&path).unwrap().tray_policy(None).unwrap()),
        7
    );
    for mask in 0..8 {
        let value = Settings {
            index: mask & 1 != 0,
            cover: mask & 2 != 0,
            subscription: mask & 4 != 0,
        };
        Store::open(&path)
            .unwrap()
            .tray_policy(Some(value))
            .unwrap();
        let saved = Store::open(&path).unwrap().tray_policy(None).unwrap();
        assert_eq!(saved, value);
        let mode = bits(saved) | READY;
        for item in [INDEX, COVER, SUBSCRIPTION] {
            assert!(enabled(mode, item));
            assert_eq!(enabled(mode | BACKGROUND, item), mask & item != 0);
            assert!(!enabled(mode | STOPPED, item));
            assert!(!enabled(mode | BACKGROUND | STOPPED, item));
        }
        println!(
            "FIXTURE A3 reopened index={} cover={} subscription={} foreground=111 exit=000",
            saved.index as u8, saved.cover as u8, saved.subscription as u8
        );
    }
    let mut clock = clock::Clock::default();
    clock.sync(
        S,
        vec![
            group(-1),
            Group {
                grant: Some(1),
                ..group(-2)
            },
        ],
        None,
    );
    assert!(clock.next(0, false, true, true).is_some());
    for t in 1..=300 {
        clock.hint(-2);
        assert!(clock.next(t * 1000, false, false, true).is_none());
    }
    println!("FIXTURE A3 before-stop=1 after-stop=0 over 300 ticks with 300 hints");
}
fn raw(lo: i32, hi: i32) -> Value {
    let items=(lo..=hi).rev().map(|id|json!({"id":id,"date":id,"chat":{"id":"-7","protected":false},"protected":false,"text":"Clip","media":{"id":format!("document:{id}"),"name":"a.mp4","kind":"video","mime":"video/mp4","size":100,"duration":30,"width":1920,"height":1080}})).collect::<Vec<_>>();
    json!({"items":items,"next_cursor":lo})
}
#[test]
fn a3_restart_dual_cursors_replay_no_queue() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let root = dir
        .path()
        .canonicalize()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    db.call(|c| {
        c.execute_batch(
            r#"CREATE TABLE IF NOT EXISTS account_proxy(account INTEGER PRIMARY KEY REFERENCES accounts(id), port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)) STRICT;
    INSERT INTO account_proxy VALUES(1,9876);
    INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES
    (1,-7,'{"id":"-7","kind":"group","protected":true}',1),
    (1,-8,'{"id":"-8","kind":"group","protected":null}',2),
    (1,-9,'{"id":"-9","kind":"group","protected":false}',3);
    UPDATE tracked_groups SET permission='lost' WHERE peer=-9;
    INSERT INTO tasks(account,peer,message,media,bytes) VALUES(1,-7,88,'document:88',100);
    INSERT INTO tracking_grants VALUES(1,-7,1,1);
    INSERT INTO tracking_grant_scope SELECT 1,-7,root,100,100,'media',0 FROM catalog_roots;
    INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,100);"#,
        )?;
        Ok(())
    })
    .unwrap();
    let (scope, cooling, groups) = db.cadence_groups(1, root.clone(), 7890).unwrap();
    assert!(!cooling);
    assert_eq!(scope.port, 9876);
    assert_eq!(
        groups,
        vec![Group {
            grant: Some(1),
            ..group(-7)
        }]
    );
    assert!(db.cadence_groups(1, "wrong".into(), 7890).is_err());
    let t = db.catalog_ticket(1, -7).unwrap();
    let (t, _) = page::commit_index(&db, t, raw(96, 100), None).unwrap();
    assert_eq!(db.task_count(1).unwrap(), 1);
    let first = db.discovery_fence(1, -7).unwrap();
    assert!(commit(&db, first, raw(104, 106)).unwrap());
    assert!(commit(&db, first, raw(104, 106)).is_err());
    drop(db);
    let db = Store::open(&path).unwrap();
    let (s, _, groups) = db.cadence_groups(1, root.clone(), 7890).unwrap();
    assert_eq!(s, scope);
    assert!(groups[0].gap);
    let f = db.discovery_fence(1, -7).unwrap();
    assert_eq!(f.cursor, Some(104));
    assert_eq!(db.catalog_progress(t).unwrap().next, Some(95));
    assert!(!commit(&db, f, raw(101, 103)).unwrap());
    assert!(!commit(&db, db.discovery_fence(1, -7).unwrap(), raw(100, 106)).unwrap());
    assert_eq!(db.catalog_progress(t).unwrap().next, Some(95));
    db.call(|c|{
        let row:(i64,i64,i64)=c.query_row("SELECT (SELECT count(*) FROM discovery_candidates),(SELECT watermark FROM discovery_state),(SELECT count(*) FROM tasks WHERE state='waiting' AND attempt=0)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!(row,(6,106,1));
        c.execute_batch("UPDATE discovery_state SET pause_head=106,index_paused=1;")?;Ok(())
    }).unwrap();
    let mut clock = clock::Clock::default();
    clock.sync(s, db.cadence_groups(1, root.clone(), 7890).unwrap().2, None);
    assert!(clock.next(0, false, true, true).is_none());
    db.scan_wait(1, 90).unwrap();
    assert!(db.cadence_groups(1, root, 7890).unwrap().1);
    assert!(db.discovery_fence(1, -7).is_err());
    assert_eq!(db.task_count(1).unwrap(), 1);
    println!(
        "FIXTURE A3 restart catalog-next=95 subscription-cursor=104->null watermark=100->106 replay=6 unique candidates manual waiting=1 started=0 paused=0 requests protected=eligible malformed/lost=excluded"
    );
}

#[test]
fn a1_outage_resumes_then_rechecks_head_without_starvation() {
    let mut clock = clock::Clock::default();
    let mut gap = Group {
        grant: Some(1),
        gap: true,
        ..group(-2)
    };
    clock.sync(S, vec![gap, group(-1)], None);
    let first = clock.next(0, false, true, true).unwrap();
    assert_eq!(first.group.peer, -2);
    clock.finish(&first, 0, Ok(Some(true)));
    clock.hint(-2);
    let other = clock.next(1, false, true, true).unwrap();
    assert_eq!(other.group.peer, -1);
    clock.finish(&other, 1, Ok(Some(false)));
    let tail = clock.next(2, false, true, true).unwrap();
    clock.finish(&tail, 2, Ok(Some(false)));
    gap.gap = false;
    clock.sync(S, vec![gap, group(-1)], None);
    let head = clock.next(3, false, true, true).unwrap();
    assert_eq!(head.group.peer, -2);
    clock.finish(&head, 3, Ok(Some(false)));
    assert!(clock.next(60_002, false, true, true).is_none());
    println!("FIXTURE A1 outage order=gap,ordinary,gap,head; duplicate wake coalesced");
}

#[test]
fn a3_sync_pause_after_snapshot_blocks_automatic_pages_not_opening_or_discovery() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("clock.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let sql = |stmt: &'static str| {
        db.call(move |c| {
            c.execute_batch(stmt)?;
            Ok(())
        })
        .unwrap()
    };
    sql(
        r#"CREATE TABLE IF NOT EXISTS account_proxy(account INTEGER PRIMARY KEY, port INTEGER NOT NULL);
        INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES
        (1,-7,'{"id":"-7","kind":"group","protected":false}',1),
        (1,-8,'{"id":"-8","kind":"group","protected":false}',2);"#,
    );
    let root = dir
        .path()
        .canonicalize()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let groups = || db.cadence_groups(1, root.clone(), 7890).unwrap().2;
    let stale = groups().into_iter().find(|g| g.peer == -7).unwrap();
    let mut clock = clock::Clock::default();
    let sync = |clock: &mut clock::Clock| clock.sync(S, groups(), Some(focused(-7)));
    sql("INSERT INTO sync_pauses VALUES(1,-7)");
    assert!(!page::automatic_index(&db, 1, stale, true).unwrap());
    sync(&mut clock);
    let open = clock.next(0, false, true, true).unwrap();
    assert!(open.opening && open.group.peer == -7);
    clock.finish(&open, 0, Ok(Some(false)));
    assert_eq!(clock.next(60000, false, true, true).unwrap().group.peer, -8);
    sql("DELETE FROM sync_pauses; INSERT INTO sync_controls(account,paused) VALUES(1,1)");
    assert!(!page::automatic_index(&db, 1, stale, true).unwrap());
    sync(&mut clock);
    assert!(clock.next(60000, false, true, true).is_none());
    sql("INSERT INTO tracking_grants VALUES(1,-7,1,1);
         INSERT INTO tracking_grant_scope SELECT 1,-7,root,100,100,'media',0 FROM catalog_roots;
         INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,100);");
    sync(&mut clock);
    let discovery = clock.next(60000, false, true, false).unwrap();
    assert!(discovery.group.grant.is_some() && !discovery.opening);
    assert!(!page::automatic_index(&db, 1, discovery.group, true).unwrap());
    assert!(clock.next(60000, false, false, true).is_none());
    sql("UPDATE sync_controls SET paused=0");
    assert!(!page::automatic_index(&db, 1, stale, false).unwrap());
    assert!(page::automatic_index(&db, 1, stale, true).unwrap());
    println!(
        "FIXTURE A3 peer/all pause stale-index=0 opening=1 other=1/0 discovery-only=1 exit=0 resume=1"
    );
}
