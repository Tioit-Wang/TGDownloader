use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Barrier};

fn sample(peer: i64) -> Value {
    json!({"id":peer.to_string(),"kind":"group","protected":false,"username":"test_group"})
}
fn setup() -> (tempfile::TempDir, Store, i64) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("fixture.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let generation = db.tracking(1).unwrap().generation;
    let ids = [-7, -8, -9, -10];
    let mut dialogs = ids.map(sample).to_vec();
    dialogs[2]["protected"] = json!(true);
    dialogs[3]["protected"] = Value::Null;
    let results = db
        .add_checked(1, generation, ids.map(|i| i.to_string()).to_vec(), dialogs)
        .unwrap();
    assert_eq!(
        results.into_iter().map(|r| r.status).collect::<Vec<_>>(),
        [
            Status::Added,
            Status::Added,
            Status::Added,
            Status::Unavailable
        ]
    );
    for i in &ids[..3] {
        db.catalog_ticket(1, *i).unwrap();
    }
    (dir, db, generation)
}
fn act(db: &Store, epoch: i64, peer: i64, revision: i64, action: Action) -> Result<Option<String>> {
    let verified = matches!(action, Action::Restore).then(|| sample(peer).to_string());
    db.manage_tracking(
        1,
        epoch,
        Some(peer.to_string()),
        Some(revision),
        action,
        verified,
    )
}
fn publish(db: &Store, peer: i64, message: i32, seconds: i64) {
    db.call(move|c|{c.execute("INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote) SELECT g.id,?,0,t.tracked_at+?,'video','fixture','test','a','normal' FROM catalog_groups g JOIN tracked_groups t USING(account,peer) WHERE g.account=1 AND g.peer=?",params![message,seconds,peer])?;Ok(())}).unwrap();
}
#[test]
fn a2_visit_does_not_read_and_history_does_not_count() {
    let (_dir, db, e) = setup();
    publish(&db, -7, 8, -1);
    publish(&db, -7, 11, 1);
    publish(&db, -8, 3, 1);
    let unread = || {
        db.tracking(1)
            .unwrap()
            .groups
            .iter()
            .map(|g| g.unread)
            .collect::<Vec<_>>()
    };
    assert_eq!(unread(), [1, 1, 0]);
    act(&db, e, -7, 1, Action::Visit).unwrap();
    let first = db.tracking(1).unwrap();
    assert_eq!(first.groups[0].resources, 2);
    assert!(first.groups[0].visited > 0);
    assert_eq!(unread(), [1, 1, 0]);
    act(&db, e, -7, 1, Action::Read).unwrap();
    assert_eq!(unread(), [0, 1, 0]);
    publish(&db, -7, 12, 2);
    db.manage_tracking(1, e, None, None, Action::ReadAll, None)
        .unwrap();
    assert_eq!(unread(), [0, 0, 0]);
    publish(&db, -7, 4, -33);
    publish(&db, -7, 13, 3);
    assert_eq!(unread(), [1, 0, 0]);
    println!(
        "FIXTURE T1a A2 history + new 110; visit 110; single 010; read all 000; older + new 100"
    );
}
#[test]
fn a3_drag_pinned_and_both_restores_keep_order_files_and_preferences() {
    let (dir, db, e) = setup();
    let paths = [dir.path().join("media"), dir.path().join("preview")];
    for (i, p) in paths.iter().enumerate() {
        std::fs::write(p, [1, 2, i as u8]).unwrap();
    }
    let digests = || {
        paths
            .each_ref()
            .map(|p| Sha256::digest(std::fs::read(p).unwrap()))
    };
    let before = digests();
    publish(&db, -9, 10, 2);
    act(
        &db,
        e,
        -9,
        1,
        Action::Move {
            target: "-7".into(),
        },
    )
    .unwrap();
    act(&db, e, -9, 1, Action::Pin { enabled: true }).unwrap();
    act(&db, e, -9, 1, Action::Visit).unwrap();
    assert!(
        act(
            &db,
            e,
            -9,
            1,
            Action::Move {
                target: "-8".into()
            }
        )
        .is_err()
    );
    db.call(|c|{c.execute_batch("INSERT INTO tracking_grants(account,peer,enabled) VALUES(1,-9,1); INSERT INTO catalog_preferences VALUES(1,-9,'{\"category\":\"video\"}');")?;Ok(())}).unwrap();
    let original = db.tracking(1).unwrap();
    assert!(original.groups[0].subscribed);
    for revision in [1, 3] {
        let ticket = db.catalog_ticket(1, -9).unwrap();
        act(&db, e, -9, revision, Action::Remove).unwrap();
        assert!(db.catalog_progress(ticket).is_err());
        assert!(db.tracking(1).unwrap().groups.last().unwrap().removed);
        let mut denied = sample(-9);
        denied["protected"] = Value::Null;
        assert!(
            db.manage_tracking(
                1,
                e,
                Some("-9".into()),
                Some(revision + 1),
                Action::Restore,
                Some(denied.to_string())
            )
            .is_err()
        );
        act(&db, e, -9, revision + 1, Action::Restore).unwrap();
        let reopened = Store::open(&dir.path().join("fixture.db")).unwrap();
        let rows = reopened.tracking(1).unwrap().groups;
        assert_eq!(
            rows.iter().map(|g| g.peer.as_str()).collect::<Vec<_>>(),
            ["-9", "-7", "-8"]
        );
        assert!(!rows[0].removed && !rows[0].subscribed && rows[0].pinned && rows[0].pending);
        assert_eq!(rows[0].visited, original.groups[0].visited);
        assert_eq!(rows[0].resources, 1);
        assert_eq!(rows[0].revision, revision + 2);
        assert_eq!(reopened.call(|c|Ok(c.query_row("SELECT json_extract(settings,'$.category') FROM catalog_preferences WHERE account=1 AND peer=-9",[],|r|r.get::<_,String>(0))?)).unwrap(),"video");
        assert_eq!(digests(), before);
    }
    act(&db, e, -9, 5, Action::Pin { enabled: false }).unwrap();
    assert_eq!(db.tracking(1).unwrap().groups[0].peer, "-9");
    println!(
        "FIXTURE T1a A3 two restore cycles, revision 1-3-5, 3 rows, grant off, both SHA256 unchanged"
    );
}
#[test]
fn a4_single_winner_stale_revision_epoch_wrong_owner_and_url() {
    let (dir, db, e) = setup();
    assert_eq!(
        act(&db, e, -7, 1, Action::Telegram).unwrap().as_deref(),
        Some("tg://resolve?domain=test_group")
    );
    assert_eq!(
        telegram(r#"{"username":"bad&x=1","kind":"group"}"#, -7).unwrap(),
        "tg://openmessage?chat_id=7"
    );
    assert!(telegram("{}", i64::MIN).is_err());
    assert!(
        db.manage_tracking(2, e, None, None, Action::ReadAll, None)
            .is_err()
    );
    assert!(act(&db, e + 1, -7, 1, Action::Remove).is_err());
    let start = Arc::new(Barrier::new(4));
    let jobs = (0..4)
        .map(|_| {
            let db = Store::open(&dir.path().join("fixture.db")).unwrap();
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                act(&db, e, -7, 1, Action::Remove).is_ok()
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(
        jobs.into_iter()
            .map(|j| j.join().unwrap())
            .filter(|ok| *ok)
            .count(),
        1
    );
    assert!(act(&db, e, -7, 1, Action::Restore).is_err());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE T1a A4 4 concurrent removals, exactly one applied; wrong owner, stale epoch/revision rejected; jobs=0"
    );
}
