use super::*;
use std::sync::{Arc, Barrier};

const ON: Choice = Choice {
    enabled: true,
    mode: Mode::Video,
    replacement: true,
};
const OFF: Choice = Choice {
    enabled: false,
    mode: Mode::Inherit,
    replacement: false,
};
fn setup() -> (tempfile::TempDir, Store, Fence) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("fixture.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let generation = db.tracking(1).unwrap().generation;
    let dialogs = vec![json!({"id":"-7","kind":"group","protected":false})];
    let added = db
        .add_checked(1, generation, vec!["-7".into()], dialogs)
        .unwrap();
    assert_eq!(added[0].status, Status::Added);
    let group = &db.tracking(1).unwrap().groups[0];
    assert_eq!((group.grant_revision, group.root_epoch), (0, 1));
    let f = Fence {
        account: 1,
        peer: -7,
        generation,
        relation: group.revision,
        grant: 0,
        epoch: group.root_epoch,
    };
    (dir, db, f)
}
fn sql(db: &Store, s: &'static str) {
    db.call(move |c| {
        c.execute_batch(s)?;
        Ok(())
    })
    .unwrap();
}
fn rows(db: &Store) -> (i64, i64, i64, i64) {
    db.call(|c|Ok(c.query_row("SELECT (SELECT count(*) FROM tracking_grants), (SELECT count(*) FROM tracking_grant_scope), (SELECT count(*) FROM catalog_groups), (SELECT count(*) FROM catalog_replacement_policy)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?)).unwrap()
}
#[test]
fn latest_requires_one_consistent_message_and_strict_request() {
    let valid = json!({"items":[{"id":100,"chat":{"id":"-7","protected":true},"protected":true,"expiring":false}],"next_cursor":100});
    assert_eq!(head("-7", valid.clone()), Ok(100));
    let mut first = valid.clone();
    first["items"][0]["id"] = json!(1);
    first["next_cursor"] = Value::Null;
    assert_eq!(head("-7", first), Ok(1));
    for (key, value) in [
        ("/items", json!([])),
        ("/items", json!([{}, {}])),
        ("/items/0/id", json!(-1)),
        ("/items/0/id", json!(2147483648_i64)),
        ("/items/0/chat/id", json!("-8")),
        ("/items/0/chat/protected", Value::Null),
        ("/items/0/protected", json!("false")),
        ("/items/0/protected", Value::Null),
        ("/next_cursor", json!(0)),
        ("/next_cursor", json!(101)),
        ("/next_cursor", json!(99)),
        ("/next_cursor", Value::Null),
    ] {
        let mut bad = valid.clone();
        *bad.pointer_mut(key).unwrap() = value;
        assert!(head("-7", bad).is_err());
    }
    let mut absent = valid;
    absent.as_object_mut().unwrap().remove("next_cursor");
    assert!(head("-7", absent).is_err());
    let mut wire = json!({"account":"1","peer":"-7","root":"fixture","generation":2,"rootEpoch":1,"revision":1,"grantRevision":0,"choice":{"enabled":true,"mode":"video","replacement":false}});
    assert!(serde_json::from_value::<Request>(wire.clone()).is_ok());
    wire["baseline"] = json!(1);
    assert!(serde_json::from_value::<Request>(wire).is_err());
    println!("FIXTURE A5 head=1/100 invalid=13 client baseline rejected");
}
#[test]
fn grant_offline_close_reopen_and_historical_replacements() {
    let (dir, db, f) = setup();
    let file = dir.path().join("sentinel");
    std::fs::write(&file, b"preserve").unwrap();
    let t = db.catalog_ticket(1, -7).unwrap();
    sql(&db,"INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote) SELECT id,1,0,1,'video','fixture','fixture','new','replaced' FROM catalog_groups;
        INSERT INTO catalog_versions(resource,version) SELECT id,'old' FROM catalog_items;
        INSERT INTO catalog_versions(resource,version) SELECT id,'new' FROM catalog_items;
        INSERT INTO catalog_replacements(resource,version,previous) SELECT id,'new','old' FROM catalog_items;");
    assert!(!db.replacement_download(t).unwrap());
    let view = db.change_grant(f, ON, Some(100)).unwrap();
    let row = &serde_json::to_value(view).unwrap()["groups"][0];
    assert_eq!(row["grantRevision"], 1);
    assert_eq!(row["rootEpoch"], 1);
    assert_eq!(row["subscribed"], true);
    let read = |db: &Store| {
        db.call(|c|Ok(c.query_row("SELECT baseline,mode,replacement,s.root=r.root,activated_at>0,coalesce((SELECT after_event FROM catalog_replacement_policy),-1) FROM tracking_grant_scope s JOIN catalog_roots r USING(account)",[],|r| Ok((r.get::<_,i32>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?,r.get::<_,bool>(3)?,r.get::<_,bool>(4)?,r.get::<_,i64>(5)?)))?)).unwrap()
    };
    assert_eq!(read(&db), (100, "video".into(), true, true, true, 1));
    assert!(db.change_grant(f, OFF, None).is_err());
    sql(
        &db,
        "UPDATE tracked_groups SET permission='lost'; INSERT INTO platform_wait VALUES(1,unixepoch()+3600)",
    );
    let closed = db.change_grant(Fence { grant: 1, ..f }, OFF, None).unwrap();
    assert!(!closed.groups[0].subscribed);
    assert_eq!(closed.groups[0].grant_revision, 2);
    assert_eq!(read(&db), (100, "video".into(), true, true, true, -1));
    let f = Fence { grant: 2, ..f };
    assert!(db.change_grant(f, ON, Some(110)).is_err());
    sql(
        &db,
        "UPDATE tracked_groups SET permission='allowed'; DELETE FROM platform_wait",
    );
    db.change_grant(
        f,
        Choice {
            enabled: true,
            ..OFF
        },
        Some(120),
    )
    .unwrap();
    let reopened = Store::open(&dir.path().join("fixture.db")).unwrap();
    assert_eq!(
        read(&reopened),
        (120, "inherit".into(), false, true, true, -1)
    );
    assert_eq!(rows(&reopened), (1, 1, 1, 0));
    assert_eq!(reopened.task_count(1).unwrap(), 0);
    assert_eq!(std::fs::read(file).unwrap(), b"preserve");
    println!(
        "FIXTURE A5 grant revision 0/1/2/3 baseline 100/100/120 replacement fence 1/off/off; lost + cooling close ok; jobs 0 file unchanged"
    );
}
#[test]
fn preflight_and_commit_fence_login_root_relation_permission_and_grant() {
    let (dir, db, f) = setup();
    db.call(move |c| f.check(c, true)).unwrap();
    for stale in [
        Fence { account: 2, ..f },
        Fence { peer: -8, ..f },
        Fence { relation: 2, ..f },
        Fence { generation: 0, ..f },
        Fence { epoch: 0, ..f },
        Fence { grant: 1, ..f },
    ] {
        assert!(db.change_grant(stale, ON, Some(100)).is_err());
    }
    for change in [
        "UPDATE tracked_groups SET permission='unknown'",
        "UPDATE tracked_groups SET permission='restricted'",
        "UPDATE tracked_groups SET permission='lost'",
        "UPDATE tracked_groups SET permission='allowed',removed_at=unixepoch()",
    ] {
        sql(&db, change);
        assert!(db.change_grant(f, ON, Some(100)).is_err());
    }
    sql(&db, "UPDATE tracked_groups SET removed_at=NULL");
    let other = dir.path().join("other");
    std::fs::create_dir(&other).unwrap();
    db.catalog_select_root(1, &other).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    assert!(db.change_grant(f, ON, Some(100)).is_err());
    let f = Fence { epoch: 3, ..f };
    db.call(move |c| f.check(c, true)).unwrap();
    sql(
        &db,
        "INSERT INTO signed_out VALUES(1,0);DELETE FROM signed_out",
    );
    assert!(db.change_grant(f, ON, Some(100)).is_err());
    assert_eq!(rows(&db), (0, 0, 0, 0));
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE A5 stale owner/peer/revisions, denied/unknown/removed, root ABA and login ABA: 0 grant/scope/group/policy/job"
    );
}
#[test]
fn failure_rolls_back_grant_scope_and_policy() {
    let (_dir, db, f) = setup();
    for bad in [None, Some(0), Some(-1)] {
        assert!(db.change_grant(f, ON, bad).is_err());
    }
    sql(
        &db,
        "CREATE TEMP TRIGGER fail_policy BEFORE INSERT ON catalog_replacement_policy BEGIN SELECT RAISE(ABORT,'fixture'); END",
    );
    assert!(db.change_grant(f, ON, Some(100)).is_err());
    assert_eq!(rows(&db), (0, 0, 0, 0));
    sql(
        &db,
        "DROP TRIGGER fail_policy; CREATE TEMP TRIGGER lose_session AFTER INSERT ON catalog_replacement_policy BEGIN INSERT INTO signed_out VALUES(1,0); END",
    );
    assert!(db.change_grant(f, ON, Some(100)).is_err());
    assert_eq!(rows(&db), (0, 0, 0, 0));
    sql(&db, "DROP TRIGGER lose_session");
    assert_eq!(
        db.change_grant(f, ON, Some(100)).unwrap().groups[0].grant_revision,
        1
    );
    assert_eq!(rows(&db), (1, 1, 1, 1));
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE A5 missing baseline + policy failure + snapshot failure rolled back, retry won once"
    );
}
#[test]
fn four_connections_only_one_grant_wins() {
    let (dir, db, f) = setup();
    let gate = Arc::new(Barrier::new(4));
    let jobs = (0..4)
        .map(|_| {
            let db = Store::open(&dir.path().join("fixture.db")).unwrap();
            let gate = gate.clone();
            std::thread::spawn(move || {
                gate.wait();
                db.change_grant(f, ON, Some(100))
            })
        })
        .collect::<Vec<_>>();
    let mut won = 0;
    for job in jobs {
        match job.join().unwrap() {
            Ok(_) => won += 1,
            Err(Error::StalePage) => (),
            Err(_) => panic!("unexpected error"),
        }
    }
    assert_eq!(won, 1);
    assert_eq!(rows(&db), (1, 1, 1, 1));
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("FIXTURE A5 concurrent grants 4 => one success + three rejected stale; jobs 0");
}

mod discovery;
