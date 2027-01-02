//! B2: exercise the storage boundary with synthetic history and a synthetic engine receipt.
use super::Status;
use crate::links::intake::scanned_page;
use crate::storage::{
    Error, Store,
    catalog::{FileKey, Key, Page, Ticket, search::search},
    dedup::{Conflict, Evidence, Features, Intent, Origin, Relation},
    dispatch::{Dispatcher, Signal, Work},
    preview_cache::{Cache, Key as CacheKey},
    queue::allocated_path,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const BODY: &[u8] = b"synthetic-body";
const VIDEO: Key = Key {
    message: 2,
    item: 0,
};

fn setup() -> (tempfile::TempDir, Arc<Store>, PathBuf, i64) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("download");
    fs::create_dir(&root).unwrap();
    let db = Arc::new(Store::open(&dir.path().join("tasks.db")).unwrap());
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &root).unwrap();
    let generation = db.tracking(1).unwrap().generation;
    let ids = ["-7", "-8", "-9"];
    let dialogs = ids.map(
        |id| json!({"id":id,"kind":if id=="-9" {"private"} else {"group"},"protected":id=="-8"}),
    );
    let selected = db
        .add_checked(
            1,
            generation,
            ids.map(String::from).to_vec(),
            dialogs.into(),
        )
        .unwrap();
    assert_eq!(
        selected.into_iter().map(|r| r.status).collect::<Vec<_>>(),
        [Status::Added, Status::Added, Status::Unavailable]
    );
    let groups = db.tracking(1).unwrap().groups;
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().all(|g| !g.subscribed && g.resources == 0));
    assert_eq!(db.task_count(1).unwrap(), 0);
    (dir, db, root, generation)
}

fn wire(ticket: Ticket, source: i32, edit: i32) -> (Page, Vec<Value>) {
    let chat = json!({"id":ticket.peer.to_string(),"protected":ticket.peer == -8});
    let mut video = json!({
        "id":VIDEO.message,"date":42,"edit_date":edit,"chat":chat,"protected":ticket.peer == -8,"expiring":false,
        "media":{"id":format!("document:{source}"),"name":"clip.mp4","kind":"video",
                 "mime":"video/mp4","size":BODY.len(),"width":1920,"height":1080}
    });
    if source == 11 {
        video["media"]["variants"] =
            json!([{"media_id":"document:12","size":5,"width":640,"height":360}]);
    }
    let mut items = vec![video];
    if ticket.peer == -7 && edit == 50 {
        items.push(json!({"id":1,"date":41,"chat":chat,"protected":false,
            "media":{"id":"document:13","name":"pack.zip","kind":"file","mime":"application/zip","size":7}}));
    }
    scanned_page(ticket, json!({"items":items,"next_cursor":null}), None)
        .unwrap()
        .unwrap()
}

fn global(db: &Store, root: &Path, category: &str, count: usize) -> Value {
    let root = root
        .canonicalize()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let query = serde_json::from_value(json!({"category":category})).unwrap();
    let result = db.call(move |c| search(c, 1, &root, query)).unwrap();
    assert_eq!(result["matched"], count);
    assert_eq!(result["rows"].as_array().unwrap().len(), count);
    result
}

fn file(version: &str) -> FileKey {
    FileKey {
        key: VIDEO,
        version: version.into(),
        source: version.into(),
    }
}

fn cover(ticket: Ticket, key: &FileKey) -> CacheKey {
    CacheKey {
        peer: ticket.peer.to_string(),
        resource: format!("{}:{}:{}", key.key.message, key.key.item, key.version),
        category: "cover".into(),
        variant: key.source.clone(),
    }
}

fn manual_download(db: &Store, root: &Path, row: Value) -> (i64, PathBuf) {
    let base = root.to_str().unwrap().to_owned();
    let expected = allocated_path(1, &row, 0).unwrap();
    assert_ne!(row["path"], expected);
    assert_eq!(db.enqueue(1, base.clone(), vec![row]).unwrap(), 1);
    let job = db.claim_next(1, base).unwrap().unwrap();
    assert_eq!(job.row["path"], expected);
    assert_eq!(job.row["path_slot"], 0);
    assert_eq!(job.row["size"], BODY.len());
    let id = job.id;
    let path = root.join(job.row["path"].as_str().unwrap());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, BODY).unwrap();
    let digest = Sha256::digest(BODY)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let receipt = json!({"file":path.canonicalize().unwrap(),"sha256":digest,"bytes":BODY.len(),"reused":0,"ms":1});
    assert!(db.complete_job(job, receipt).unwrap());
    (id, path)
}

#[test]
fn tracked_idle_pages_search_cache_receipt_dedup_and_replacement() {
    let (dir, db, root, generation) = setup();
    let start = Instant::now();
    let mut d = Dispatcher::new(start);
    d.signal(&db, 1, generation, Signal::Activity, start)
        .unwrap();
    let early = start + Duration::from_secs(59);
    let status = d.signal(&db, 1, generation, Signal::Tick, early).unwrap();
    assert!(!status.idle);
    assert_eq!(status.queued, 0);
    assert!(d.claim(&db, early, |_, _| true).unwrap().is_none());
    let now = start + Duration::from_secs(60);
    let status = d.signal(&db, 1, generation, Signal::Tick, now).unwrap();
    assert!(status.idle);
    assert_eq!(status.queued, 2);
    let first = d.claim(&db, now, |_, _| true).unwrap().unwrap();
    let second = d.claim(&db, now, |_, _| true).unwrap().unwrap();
    assert_eq!((first.ticket().peer, second.ticket().peer), (-7, -8));
    assert_eq!((first.work(), second.work()), (Work::First, Work::First));
    let (page, rows) = wire(second.ticket(), 21, 50);
    let b = d.commit(&db, &second, page, rows, 0, now).unwrap();
    let (page, rows) = wire(first.ticket(), 11, 50);
    let a = d.commit(&db, &first, page, rows, 0, now).unwrap();
    assert_eq!(db.catalog_variants(a, VIDEO).unwrap().len(), 2);
    let media = global(&db, &root, "media", 2);
    for peer in ["-7", "-8"] {
        assert!(
            media["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["peer"] == peer && r["kind"] == "video")
        );
    }
    let files = global(&db, &root, "files", 1);
    assert_eq!(files["rows"][0]["media_id"], "document:13");
    assert_eq!(global(&db, &root, "all", 3)["counts"]["archive"], 1);
    let old = file("document:11");
    let cache = Cache::open(db.clone(), 1, dir.path().to_owned(), root.clone()).unwrap();
    cache.put(cover(a, &old), 0, b"preview").unwrap();
    assert_eq!(
        cache.read(cover(a, &old)).unwrap().unwrap().data,
        b"preview"
    );
    assert_eq!(db.catalog_local_id(a, old.clone()).unwrap(), None);
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE A1 allowed=2 unavailable=1 claims_59s=0 claims_60s=2 media/files/all=2/1/3 cover=7 tasks=0"
    );

    // Search results are read-only. Use the source group's indexed row for the explicit job.
    let row = db.feed_page(a, None, 10).unwrap()["rows"][0].clone();
    assert_eq!(row["media_id"], old.source);
    let (id, path) = manual_download(&db, &root, row);
    assert_eq!(db.catalog_local_id(a, old.clone()).unwrap(), Some(id));
    let target = Origin {
        ticket: b,
        file: file("document:21"),
    };
    let features = Features {
        bytes: Some(BODY.len() as u64),
        sha256: Some(Sha256::digest(BODY).into()),
        ..Default::default()
    };
    let report = db.dedup(target, Intent::Automatic, features, &[]).unwrap();
    assert_eq!(report.target.ticket, b);
    assert_eq!(report.matches.len(), 1);
    let hit = &report.matches[0];
    assert_eq!(hit.candidate.ticket, a);
    assert_eq!(hit.candidate.file.source, old.source);
    assert_eq!(hit.relation, Relation::Exact);
    assert_eq!(hit.evidence, [Evidence::Digest, Evidence::Bytes]);
    assert!(hit.reusable);
    assert_eq!(hit.local_id, Some(id));
    assert_eq!(db.task_count(1).unwrap(), 1);
    println!(
        "FIXTURE A2 explicit=1 allocated_slot=0 receipt=1 cross_peer_exact=1 reusable=1 tasks=1"
    );

    let (page, rows) = wire(a, 31, 51);
    let latest = db.catalog_commit_preview(a, page, rows).unwrap();
    let new = file("document:31");
    assert_eq!(db.replacement_events(latest, 0).unwrap().len(), 1);
    let result = global(&db, &root, "all", 3);
    let row = result["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["peer"] == "-7" && r["message_id"] == VIDEO.message)
        .unwrap();
    assert_eq!(row["catalog"]["version"], new.version);
    assert_eq!(row["catalog"]["versions"], 2);
    assert_eq!(row["catalog"]["local"], "none");
    assert_eq!(row["catalog"]["sources"], json!([]));
    assert_eq!(db.catalog_local_id(latest, new.clone()).unwrap(), None);
    assert_eq!(db.catalog_local_id(latest, old.clone()).unwrap(), Some(id));
    assert_eq!(fs::read(path).unwrap(), BODY);
    assert!(cache.read(cover(latest, &new)).unwrap().is_none());
    assert_eq!(
        cache.read(cover(latest, &old)).unwrap().unwrap().data,
        b"preview"
    );
    let target = Origin {
        ticket: latest,
        file: new,
    };
    let report = db
        .dedup(target, Intent::Automatic, Features::default(), &[])
        .unwrap();
    assert_eq!(report.matches.len(), 1);
    let prior = &report.matches[0];
    assert!(prior.conflicts.contains(&Conflict::Replacement));
    assert!(!prior.reusable && prior.local_id.is_none());
    assert_eq!(db.task_count(1).unwrap(), 1);
    assert!(
        db.claim_next(1, root.to_str().unwrap().into())
            .unwrap()
            .is_none()
    );
    println!(
        "FIXTURE A3 cards=3 versions=2 replacement_events=1 new_local=0 old_local=1 old_cover=7 new_cover=0 automatic_jobs=0"
    );
}

#[test]
fn cancelled_and_stale_leases_cannot_write_or_download() {
    let (_dir, db, root, generation) = setup();
    let now = Instant::now();
    let mut d = Dispatcher::new(now);
    let claim = |d: &mut Dispatcher| {
        d.enqueue(&db, 1, generation, -7, Work::Screen, now)
            .unwrap();
        d.claim(&db, now, |_, _| true).unwrap().unwrap()
    };
    let cancelled = claim(&mut d);
    let (page, rows) = wire(cancelled.ticket(), 11, 50);
    d.cancel(-7);
    assert!(!d.current(&cancelled));
    assert!(matches!(
        d.commit(&db, &cancelled, page, rows, 0, now),
        Err(Error::StalePage)
    ));
    let stale = claim(&mut d);
    assert_eq!(stale.ticket(), cancelled.ticket());
    let (page, rows) = wire(stale.ticket(), 11, 50);
    db.catalog_cancel(1, -7).unwrap();
    assert!(matches!(
        d.commit(&db, &stale, page, rows, 0, now),
        Err(Error::StalePage)
    ));
    let fresh = claim(&mut d);
    assert_ne!(fresh.ticket(), stale.ticket());
    let p = db.catalog_progress(fresh.ticket()).unwrap();
    assert!(p.covered.is_empty() && p.next.is_none());
    assert_eq!(p.rows, 0);
    global(&db, &root, "all", 0);
    assert_eq!(db.task_count(1).unwrap(), 0);
    let (page, rows) = wire(fresh.ticket(), 11, 50);
    let committed = d.commit(&db, &fresh, page, rows, 0, now).unwrap();
    let (late, rows) = wire(stale.ticket(), 31, 51);
    assert!(matches!(
        d.commit(&db, &stale, late, rows, 0, now),
        Err(Error::StalePage)
    ));
    assert_eq!(db.catalog_progress(committed).unwrap().rows, 2);
    assert!(db.replacement_events(committed, 0).unwrap().is_empty());
    assert_eq!(
        global(&db, &root, "media", 1)["rows"][0]["media_id"],
        "document:11"
    );
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!(
        "FIXTURE A4 cancelled=stale revision=stale rows=0 coverage=0 retry_rows=2 replay=stale replacements=0 tasks=0"
    );
}

#[test]
fn two_restore_paths_keep_real_receipt_file_and_preview() {
    use super::manage::Action;
    let (dir, db, root, generation) = setup();
    let ticket = db.catalog_ticket(1, -7).unwrap();
    let (page, rows) = wire(ticket, 11, 50);
    let mut ticket = db.catalog_commit_preview(ticket, page, rows).unwrap();
    let row = db.feed_page(ticket, None, 10).unwrap()["rows"][0].clone();
    let old = file("document:11");
    let (id, path) = manual_download(&db, &root, row);
    let cache = Cache::open(db.clone(), 1, dir.path().to_owned(), root.clone()).unwrap();
    cache.put(cover(ticket, &old), 0, b"kept").unwrap();
    let act = |rev, action, verified| {
        db.manage_tracking(
            1,
            generation,
            Some("-7".into()),
            Some(rev),
            action,
            verified,
        )
        .unwrap()
    };
    act(1, Action::Pin { enabled: true }, None);
    for rev in [1, 3] {
        act(rev, Action::Remove, None);
        assert!(db.catalog_progress(ticket).is_err());
        assert!(db.tracking(1).unwrap().groups[1].removed);
        assert_eq!(fs::read(&path).unwrap(), BODY);
        assert_eq!(
            cache.read(cover(ticket, &old)).unwrap().unwrap().data,
            b"kept"
        );
        let dialog = json!({"id":"-7","kind":"group","protected":false}).to_string();
        act(rev + 1, Action::Restore, Some(dialog));
        ticket = db.catalog_ticket(1, -7).unwrap();
        let rows = db.tracking(1).unwrap().groups;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].peer, "-7");
        assert!(rows[0].pinned && !rows[0].removed && !rows[0].subscribed);
        assert_eq!(rows[0].revision, rev + 2);
        assert_eq!(db.catalog_progress(ticket).unwrap().rows, 2);
        assert_eq!(db.catalog_local_id(ticket, old.clone()).unwrap(), Some(id));
        assert_eq!(
            cache.read(cover(ticket, &old)).unwrap().unwrap().data,
            b"kept"
        );
        assert_eq!(db.task_count(1).unwrap(), 1);
        assert!(
            db.claim_next(1, root.to_str().unwrap().into())
                .unwrap()
                .is_none()
        );
    }
    println!(
        "FIXTURE T1a A3 production manual receipt retained 2 cycles; revision 1/3/5 pinned, index 2; body and preview byte identical; new claims 0"
    );
}
