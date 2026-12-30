use super::*;
use crate::storage::catalog::{Page, Span};
use serde_json::json;

fn fixture() -> (tempfile::TempDir, Store, Request) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("v.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let generation = db.tracking(1).unwrap().generation;
    let ids = ["-71", "-72", "-73"];
    db.add_checked(
        1,
        generation,
        ids.map(str::to_string).to_vec(),
        ids.map(|p| json!({"id":p,"kind":"group","protected":false}))
            .to_vec(),
    )
    .unwrap();
    for peer in [-71, -72] {
        db.catalog_ticket(1, peer).unwrap();
        db.manage_tracking(
            1,
            generation,
            Some(peer.to_string()),
            Some(1),
            manage::Action::Remove,
            None,
        )
        .unwrap();
    }
    let request = Request {
        account: "1".into(),
        root: dir.path().canonicalize().unwrap().to_str().unwrap().into(),
        generation,
        peer: "-71".into(),
        revision: 2,
        root_epoch: 1,
        visit: "aaaaaaaa-bbbb-cccc-dddd".into(),
        open: true,
    };
    (dir, db, request)
}
fn page() -> Page {
    Page {
        account: 1,
        peer: -71,
        cursor: None,
        scanned: Span { lo: 1, hi: 10 },
        resources: vec![],
    }
}
#[test]
fn a1_foreground_only_no_tracking_grant_or_queue() {
    let (_d, db, r) = fixture();
    let token = Some(r.visit.as_str());
    assert!(db.browse_scope(1, -71, None, false).is_err());
    assert!(db.browse_scope(1, -71, token, false).is_err());
    assert!(db.browse_scope(1, -73, None, true).is_ok());
    db.change_visit(1, r.clone()).unwrap();
    assert!(db.browse_scope(1, -71, token, false).is_ok());
    assert!(db.browse_scope(1, -71, token, true).is_err());
    assert!(db.browse_scope(1, -71, None, true).is_err());
    assert!(db.browse_scope(1, -72, token, false).is_err());
    assert!(db.browse_scope(1, -73, token, false).is_err());
    assert!(db.browse_scope(2, -71, token, false).is_err());
    let t = db.catalog_ticket(1, -71).unwrap();
    let updated = db.catalog_commit_preview(t, page(), vec![]).unwrap();
    assert_eq!(
        db.catalog_progress(updated).unwrap().covered,
        vec![Span { lo: 1, hi: 10 }]
    );
    let view = db.tracking(1).unwrap();
    let group = view.groups.iter().find(|g| g.peer == r.peer).unwrap();
    assert!(group.removed && !group.pending && !group.subscribed && group.grant_revision == 0);
    let counts:(i64,i64,i64)=db.call(|c|Ok(c.query_row("SELECT (SELECT count(*) FROM tasks),(SELECT count(*) FROM tracking_grants),(SELECT count(*) FROM subscriptions)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?)).unwrap();
    assert_eq!(counts, (0, 0, 0));
    println!(
        "FIXTURE T1b-A1 expansion=0 idle=denied foreground=allowed coverage=1..10 tasks/grants/subscriptions=0/0/0 removed=true"
    );
}
#[test]
fn a2_cancel_invalidates_late_page_and_stale_close_cannot_cancel_reopen() {
    let (_d, db, mut r) = fixture();
    db.change_visit(1, r.clone()).unwrap();
    let stale = db.catalog_ticket(1, -71).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|s| {
        let store = &db;
        let late = s.spawn(move || {
            rx.recv().unwrap();
            store.catalog_commit_preview(stale, page(), vec![])
        });
        r.open = false;
        db.change_visit(1, r.clone()).unwrap();
        tx.send(()).unwrap();
        assert!(matches!(late.join().unwrap(), Err(Error::StalePage)));
    });
    let mut fresh = r.clone();
    fresh.open = true;
    fresh.visit = "bbbbbbbb-cccc-dddd-eeee".into();
    db.change_visit(1, fresh.clone()).unwrap();
    let now = db.catalog_ticket(1, -71).unwrap();
    db.change_visit(1, r.clone()).unwrap();
    assert!(db.browse_scope(1, -71, Some(&r.visit), false).is_err());
    assert!(db.browse_scope(1, -71, Some(&fresh.visit), false).is_ok());
    assert!(db.catalog_progress(now).unwrap().covered.is_empty());
    db.change_visit(
        1,
        Request {
            peer: "-72".into(),
            visit: "cccccccc-dddd-eeee-ffff".into(),
            ..fresh.clone()
        },
    )
    .unwrap();
    assert!(db.browse_scope(1, -71, Some(&fresh.visit), false).is_err());
    assert!(db.catalog_commit_preview(now, page(), vec![]).is_err());
    println!(
        "FIXTURE T1b-A2 close-before-response=stale late-close=ignored switch-peer=revoked old-page-commits=0"
    );
}
#[test]
fn a2_open_rejects_wrong_epoch_permission_and_restart() {
    let (d, db, r) = fixture();
    for invalid in [
        Request {
            generation: 0,
            ..r.clone()
        },
        Request {
            revision: 1,
            ..r.clone()
        },
        Request {
            root_epoch: 2,
            ..r.clone()
        },
        Request {
            root: String::new(),
            ..r.clone()
        },
        Request {
            peer: "-73".into(),
            ..r.clone()
        },
    ] {
        assert!(db.change_visit(1, invalid).is_err())
    }
    db.change_visit(1, r.clone()).unwrap();
    let other = Store::open(&d.path().join("v.db")).unwrap();
    assert!(other.browse_scope(1, -71, Some(&r.visit), false).is_err());
    db.catalog_select_root(1, d.path()).unwrap();
    assert!(db.browse_scope(1, -71, Some(&r.visit), false).is_err());
    db.call(|c| {
        c.execute(
            "UPDATE tracked_groups SET permission='lost' WHERE peer=-71",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(db.change_visit(1, Request { root_epoch: 2, ..r }).is_err());
    println!("FIXTURE T1b-A2 stale-generation/revision/root/epoch/permission/other-store=denied");
}

#[test]
fn a1_workspace_path_matches_canonical_catalog_root_but_not_another_folder() {
    let (dir, db, mut request) = fixture();
    request.root = dir.path().to_str().unwrap().to_owned();
    assert!(
        db.change_visit(1, request.clone()).is_ok(),
        "selected workspace path rejected"
    );
    let other = tempfile::tempdir().unwrap();
    request.root = other.path().to_str().unwrap().to_owned();
    assert!(db.change_visit(1, request.clone()).is_err());
    assert!(db.browse_scope(1, -71, Some(&request.visit), false).is_ok());
    println!(
        "FIXTURE selected workspace path accepted, different root rejected, original visit preserved"
    );
}
