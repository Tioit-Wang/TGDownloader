use super::*;
use std::fs;

#[test]
fn dynamic_override_across_restart_and_account_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("policy.db");
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.register(2, "b".repeat(64)).unwrap();
    let initial = json!({"global":"mark","override":null,"source":"global","effective":"mark"});
    assert_eq!(db.sharing_policy(1, Some(-1)).unwrap(), initial);
    db.set_sharing_policy(1, Some(-2), Some("mark".into()))
        .unwrap();
    db.set_sharing_policy(1, None, Some("review".into()))
        .unwrap();
    drop(db);
    let db = Store::open(&path).unwrap();
    let inherited =
        json!({"global":"review","override":null,"source":"global","effective":"review"});
    assert_eq!(db.sharing_policy(1, Some(-1)).unwrap(), inherited);
    assert_eq!(
        db.sharing_policy(1, Some(-2)).unwrap(),
        json!({"global":"review","override":"mark","effective":"mark","source":"group"})
    );
    assert_eq!(db.set_sharing_policy(1, Some(-2), None).unwrap(), inherited);
    assert_eq!(db.sharing_policy(2, Some(-2)).unwrap(), initial);
    assert!(db.set_sharing_policy(1, None, None).is_err());
    assert!(
        db.set_sharing_policy(1, Some(0), Some("mark".into()))
            .is_err()
    );
    assert!(
        db.set_sharing_policy(1, None, Some("delete".into()))
            .is_err()
    );
    assert_eq!(db.sharing_policy(1, None).unwrap(), inherited);
    println!("FIXTURE A1 mark/mark -> restart review/mark -> clear review/review; account2 mark");
}

const SHA: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
fn job(db: &Store, root: &str, account: i64, peer: i64) -> Job {
    let row = json!({"peer":peer.to_string(),"message_id":1,"media_id":"photo:77","size":3,"path":format!("{peer}.jpg")});
    assert_eq!(
        db.enqueue_legacy_fixture(account, root.into(), vec![row])
            .unwrap(),
        1
    );
    db.claim_next(account, root.into()).unwrap().unwrap()
}
fn seed() -> (tempfile::TempDir, Store, String, Value) {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("index.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    let root = tmp.path().to_str().unwrap().to_owned();
    let first = job(&db, &root, 1, -1);
    let file = tmp.path().join("-1.jpg");
    fs::write(&file, b"abc").unwrap();
    let mut receipt = json!({"file":file.canonicalize().unwrap(),"bytes":3,"sha256":SHA,"ms":1,"reused":0,"owns_file":true});
    assert!(db.complete_job(first, receipt.clone()).unwrap());
    receipt["owns_file"] = json!(false);
    receipt["reused"] = json!(3);
    receipt["sharing_generation"] = json!(generation(&db));
    (tmp, db, root, receipt)
}
fn generation(db: &Store) -> i64 {
    db.call(|c| {
        Ok(c.query_row(
            "SELECT generation FROM sharing_entities WHERE account=1",
            [],
            |r| r.get(0),
        )?)
    })
    .unwrap()
}
fn counts(db: &Store) -> (i64, i64, i64) {
    db.call(|c|Ok(c.query_row("SELECT (SELECT count(*) FROM sharing_entities),(SELECT count(*) FROM receipts),(SELECT count(*) FROM sharing_bindings)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?)).unwrap()
}
#[test]
fn generation_permissions_and_bytes_rechecked_at_commit() {
    let (tmp, db, root, mut reuse) = seed();
    let target = job(&db, &root, 1, -2);
    db.call(|c| {
        c.execute("INSERT INTO tracked_groups(account,peer,dialog,sort_key,permission) VALUES(1,-2,'{}',1,'lost')",[])?;
        Ok(())
    }).unwrap();
    assert!(matches!(
        db.complete_job(target.clone(), reuse.clone()),
        Err(Error::StalePage)
    ));
    db.call(|c| {
        c.execute(
            "UPDATE tracked_groups SET permission='allowed' WHERE account=1 AND peer=-2",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let path = tmp.path().join("-1.jpg");
    fs::write(&path, b"xyz").unwrap();
    assert!(db.complete_job(target.clone(), reuse.clone()).is_err());
    fs::remove_file(&path).unwrap();
    assert!(db.complete_job(target.clone(), reuse.clone()).is_err());
    fs::write(&path, b"abc").unwrap();
    let other = tempfile::tempdir().unwrap();
    db.catalog_select_root(1, other.path()).unwrap();
    reuse["sharing_generation"] = json!(generation(&db));
    assert!(db.complete_job(target.clone(), reuse.clone()).is_err());
    db.catalog_select_root(1, tmp.path()).unwrap();
    assert!(db.complete_job(target.clone(), reuse.clone()).is_err());
    reuse["sharing_generation"] = json!(generation(&db));
    db.call(|c|{c.execute_batch("CREATE TRIGGER fail_share BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'fixture'); END;")?;Ok(())}).unwrap();
    assert!(db.complete_job(target.clone(), reuse.clone()).is_err());
    assert_eq!(counts(&db), (1, 1, 0));
    db.call(|c| {
        c.execute_batch("DROP TRIGGER fail_share")?;
        Ok(())
    })
    .unwrap();
    assert!(db.complete_job(target.clone(), reuse.clone()).unwrap());
    assert!(!db.complete_job(target, reuse.clone()).unwrap());
    assert_eq!(counts(&db), (1, 2, 1));
    db.register(2, "b".repeat(64)).unwrap();
    reuse["sharing_generation"] = json!(generation(&db));
    assert!(db.complete_job(job(&db, &root, 2, -3), reuse).is_err());
    assert_eq!(counts(&db), (1, 2, 1));
    println!(
        "FIXTURE A3 lost permission/changed/missing/root/ABA/account rejected; replay=false; rollback entities/refs/bindings 1/1/0 then 1/2/1"
    );
}
#[test]
fn independent_copy_does_not_change_settings_or_share_identity() {
    let (tmp, db, root, mut receipt) = seed();
    let policy = db.sharing_policy(1, Some(-2)).unwrap();
    assert_eq!(counts(&db), (1, 1, 0));
    let target = job(&db, &root, 1, -2);
    let copy = tmp.path().join("-2.jpg");
    fs::copy(tmp.path().join("-1.jpg"), &copy).unwrap();
    receipt
        .as_object_mut()
        .unwrap()
        .remove("sharing_generation");
    receipt["file"] = json!(copy.canonicalize().unwrap());
    receipt["owns_file"] = json!(true);
    receipt["reused"] = json!(0);
    assert!(db.complete_job(target, receipt).unwrap());
    assert_eq!(counts(&db), (2, 2, 0));
    assert_eq!(db.sharing_policy(1, Some(-2)).unwrap(), policy);
    fs::write(copy, b"xyz").unwrap();
    assert_eq!(fs::read(tmp.path().join("-1.jpg")).unwrap(), b"abc");
    println!(
        "FIXTURE A3 before E1<-G1; copy E1<-G1 E2<-G2 equal SHA distinct paths; edit E2 leaves E1 unchanged"
    );
}
