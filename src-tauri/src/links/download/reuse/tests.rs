use super::*;
use sha2::{Digest, Sha256};
use std::fs;

const SOURCE: &str = "document:77";
fn fixture() -> (tempfile::TempDir, Store, String) {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("test.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    (tmp, db, root)
}
fn row(peer: i64, source: &str) -> Value {
    json!({"peer":peer.to_string(),"message_id":1,"media_id":source,"size":3,"path":format!("{peer}.mp4")})
}
fn claim(db: &Store, root: &str, peer: i64, source: &str, copy: bool) -> Job {
    assert_eq!(
        db.enqueue_manual(1, root.into(), vec![row(peer, source)], copy)
            .unwrap(),
        1
    );
    db.claim_next(1, root.into()).unwrap().unwrap()
}
fn write(db: &Store, root: &str, job: Job, bytes: &[u8]) -> String {
    let path = Path::new(root).join(job.row["path"].as_str().unwrap());
    fs::write(&path, bytes).unwrap();
    let file = path.canonicalize().unwrap().to_str().unwrap().to_owned();
    let digest = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert!(
        db.complete_job(
            job,
            json!({"owns_file":true,"file":file,"sha256":digest,"bytes":3,"reused":0,"ms":1})
        )
        .unwrap()
    );
    file
}
fn lookup(db: &Store, root: &str, job: &Job) -> Option<Value> {
    find(db, Path::new(root), job, Instant::now()).unwrap()
}

#[test]
fn same_id_size_conflict_before_limit_and_again_at_commit() {
    let (_tmp, db, root) = fixture();
    for peer in -8..0 {
        write(&db, &root, claim(&db, &root, peer, SOURCE, false), b"abc");
    }
    let target = claim(&db, &root, -10, SOURCE, false);
    let prior = lookup(&db, &root, &target).unwrap();
    let ninth = write(&db, &root, claim(&db, &root, -9, SOURCE, false), b"xyz");
    assert!(lookup(&db, &root, &target).is_none());
    assert!(db.complete_job(target.clone(), prior.clone()).is_err());
    db.call(|c| Ok(c.execute("DELETE FROM receipts WHERE peer='-9'", [])?))
        .unwrap();
    // The repair copy still records a different digest even without the receipt.
    assert!(lookup(&db, &root, &target).is_none());
    assert!(db.active(&target).unwrap());
    assert_eq!(fs::read(ninth).unwrap(), b"xyz");
    assert_eq!(fs::read(prior["file"].as_str().unwrap()).unwrap(), b"abc");
    println!(
        "FIXTURE same-ID/size: 8+1 distinct digest, precheck=None stale commit rejected, missing receipt still disputed"
    );
}

#[test]
fn explicit_variant_missing_receipt_alias_and_wrong_binding_cannot_share() {
    let (tmp, db, root) = fixture();
    let path = write(&db, &root, claim(&db, &root, -1, SOURCE, false), b"abc");
    let target = claim(&db, &root, -2, SOURCE, false);
    let prior = lookup(&db, &root, &target).unwrap();
    let mut no_generation = prior.clone();
    no_generation
        .as_object_mut()
        .unwrap()
        .remove("sharing_generation");
    assert!(db.complete_job(target.clone(), no_generation).is_err());
    let low = claim(&db, &root, -3, "document:88", false);
    assert!(lookup(&db, &root, &low).is_none());
    assert!(db.complete_job(low, prior.clone()).is_err());
    let alias = tmp.path().join("alias.mp4");
    fs::hard_link(&path, &alias).unwrap();
    assert!(lookup(&db, &root, &target).is_none());
    assert!(db.complete_job(target.clone(), prior.clone()).is_err());
    fs::remove_file(alias).unwrap();
    db.call(|c| {
        Ok(c.execute(
            "UPDATE tasks SET relative='elsewhere.mp4' WHERE peer=-1",
            [],
        )?)
    })
    .unwrap();
    assert!(lookup(&db, &root, &target).is_none());
    assert!(db.complete_job(target.clone(), prior.clone()).is_err());
    db.call(|c| Ok(c.execute("DELETE FROM receipts WHERE peer='-1'", [])?))
        .unwrap();
    assert!(lookup(&db, &root, &target).is_none());
    assert!(db.complete_job(target, prior).is_err());
    assert_eq!(fs::read(path).unwrap(), b"abc");
}

#[test]
fn one_shot_copy_survives_restart_and_does_not_leak_into_next_allocation() {
    let (tmp, db, root) = fixture();
    let original = write(&db, &root, claim(&db, &root, -1, SOURCE, false), b"abc");
    let normal = claim(&db, &root, -2, SOURCE, false);
    let prior = lookup(&db, &root, &normal).unwrap();
    let policy = db.sharing_policy(1, Some(-3)).unwrap();
    assert_eq!(
        db.enqueue_manual(1, root.clone(), vec![row(-3, SOURCE)], true)
            .unwrap(),
        1
    );
    drop(db);
    let db = Store::open(&tmp.path().join("test.db")).unwrap();
    let copy = db.claim_next(1, root.clone()).unwrap().unwrap();
    assert!(lookup(&db, &root, &copy).is_none());
    assert!(db.complete_job(copy.clone(), prior).is_err());
    let new = write(&db, &root, copy, b"abc");
    assert_ne!(new, original);
    fs::write(&new, b"xyz").unwrap();
    assert_eq!(fs::read(original).unwrap(), b"abc");
    assert_eq!(db.sharing_policy(1, Some(-3)).unwrap(), policy);
    let cancelled = claim(&db, &root, -4, SOURCE, true);
    assert!(db.control(1, cancelled.id, Control::Cancel).unwrap());
    let retry = claim(&db, &root, -4, SOURCE, false);
    assert_eq!(retry.id, cancelled.id);
    assert!(lookup(&db, &root, &retry).is_some());
    println!(
        "FIXTURE save_copy=true -> reopen -> no reuse, independent files, policy unchanged; tombstone reallocated -> reuse enabled"
    );
}

fn subscription(db: &Store, root: &str) -> Job {
    db.catalog_ticket(1, -70).unwrap();
    let workspace = root.to_owned();
    db.call(move |c| {
        c.execute("INSERT INTO workspace_roots VALUES(1,?)", [workspace])?;
        c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-70,'{}',1);
            INSERT INTO tracking_grants VALUES(1,-70,1,1);
            INSERT INTO tracking_grant_scope SELECT 1,-70,root,1,1,'inherit',0 FROM catalog_roots;
            INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-70,1,1);")?;
        let data = json!({"peer":"-70","message_id":2,"media_id":SOURCE,"kind":"video","mime":"video/mp4","size":3});
        c.execute("INSERT INTO discovery_candidates SELECT 1,-70,1,2,0,?1,?1,2,0,root,'',NULL,?2 FROM catalog_roots",
            rusqlite::params![SOURCE,data.to_string()])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        super::super::subscriptions::stage(db, 1, root.into()).unwrap(),
        1
    );
    db.claim_scoped(1, root.into(), true).unwrap().unwrap()
}

#[test]
fn subscription_uses_the_routed_task_even_outside_path_limit() {
    let (_tmp, db, root) = fixture();
    let chosen = write(&db, &root, claim(&db, &root, -9, SOURCE, false), b"abc");
    for peer in -8..0 {
        write(&db, &root, claim(&db, &root, peer, SOURCE, false), b"abc");
    }
    let job = subscription(&db, &root);
    let hit = lookup(&db, &root, &job).unwrap();
    assert_eq!(hit["file"], chosen);
    fs::write(&chosen, b"xyz").unwrap();
    assert!(lookup(&db, &root, &job).is_none());
    assert!(db.complete_job(job.clone(), hit.clone()).is_err());
    fs::write(&chosen, b"abc").unwrap();
    assert!(db.complete_job(job, hit).unwrap());
    db.call(|c| {
        assert!(
            c.prepare(
                "SELECT 1 FROM subscription_routes z JOIN tasks t ON t.rowid=z.task_id
            JOIN receipts r ON r.path=t.receipt_path WHERE z.action='reuse' AND z.relation='exact'
            AND t.peer=-9 AND r.peer='-70' AND r.reused=3"
            )?
            .exists([])?
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn subscription_rechecks_route_binding_and_conflict_at_commit() {
    let (_tmp, db, root) = fixture();
    write(&db, &root, claim(&db, &root, -1, SOURCE, false), b"abc");
    write(&db, &root, claim(&db, &root, -2, SOURCE, false), b"abc");
    let job = subscription(&db, &root);
    let hit = lookup(&db, &root, &job).unwrap();
    let reject = || {
        assert!(lookup(&db, &root, &job).is_none());
        assert!(db.complete_job(job.clone(), hit.clone()).is_err());
        assert!(db.active(&job).unwrap());
    };
    for sql in [
        "UPDATE subscription_routes SET task_id=2",
        "UPDATE subscription_routes SET task_id=1,action='download'",
        "UPDATE subscription_routes SET action='reuse',relation='other_quality'",
        "UPDATE subscription_routes SET relation='exact'; UPDATE subscription_routes SET version='document:999'",
        "UPDATE subscription_routes SET version='document:77'; UPDATE tasks SET attempt=attempt+1 WHERE peer=-1",
    ] {
        db.call(move |c| {
            c.execute_batch(sql)?;
            Ok(())
        })
        .unwrap();
        reject();
    }
    db.call(|c| Ok(c.execute("UPDATE tasks SET attempt=attempt-1 WHERE peer=-1", [])?))
        .unwrap();
    assert!(lookup(&db, &root, &job).is_some());
    write(&db, &root, claim(&db, &root, -3, SOURCE, false), b"xyz");
    reject();
}
