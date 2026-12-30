use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
fn sandbox() -> (tempfile::TempDir, Cache) {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    fs::create_dir(dir.join("download")).unwrap();
    let c = reopen(dir);
    (temp, c)
}
fn reopen(dir: &Path) -> Cache {
    let db = Arc::new(Store::open(&dir.join("test.db")).unwrap());
    db.register(1, "a".repeat(64)).unwrap();
    Cache::open(db, 1, dir.to_owned(), dir.join("download")).unwrap()
}
fn key(n: i64) -> Key {
    Key {
        peer: "-1".into(),
        resource: format!("{n}:0:v1"),
        category: "cover".into(),
        variant: "jpeg".into(),
    }
}
fn scope() -> Scope {
    Scope {
        peer: Some("-1".into()),
        categories: vec!["cover".into()],
    }
}
#[test]
fn a1_no_ttl_count_or_tracking_eviction() {
    let (temp, c) = sandbox();
    c.query(|db, _| {
        db.execute_batch(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',1)",
        )?;
        Ok(())
    })
    .unwrap();
    for n in 0..43 {
        c.put(key(n), 7, &[n as u8]).unwrap();
    }
    c.query(|db, _| {
        db.execute_batch(
            "UPDATE tracked_groups SET tracked_at=unixepoch()-691200,removed_at=unixepoch()-691200",
        )?;
        Ok(())
    })
    .unwrap();
    drop(c);
    let cache = reopen(temp.path());
    assert!(cache.db.tracking(1).unwrap().groups[0].removed);
    for n in 0..43 {
        let r = cache.read(key(n)).unwrap().unwrap();
        assert_eq!(r.start, 7);
        assert_eq!(r.data, [n as u8]);
    }
    assert_eq!(cache.usage().unwrap().rows[0].count, 43);
}
#[test]
fn a2_copy_stops_at_floor_then_restarts_and_switches() {
    let (temp, mut c) = sandbox();
    let bytes = vec![8; 300000];
    c.put(key(1), 0, &bytes).unwrap();
    let old = c.root().unwrap();
    static N: AtomicUsize = AtomicUsize::new(0);
    c.probe = Some(|_| {
        Ok((
            "sandbox-target".into(),
            if N.fetch_add(1, Ordering::SeqCst) >= 4 {
                5 * volume::GIB
            } else {
                9 * volume::GIB
            },
        ))
    });
    assert_eq!(c.migrate(temp.path()), Err(volume::LOW));
    assert_eq!(N.load(Ordering::SeqCst), 5);
    assert_eq!(c.root().unwrap().dir, old.dir);
    assert_eq!(c.read(key(1)).unwrap().unwrap().data, bytes);
    assert_eq!(c.put(key(2), 0, b"denied"), Err(volume::LOW));
    assert!(c.read(key(2)).unwrap().is_none());
    drop(c);
    let c = reopen(temp.path());
    let before = c.read(key(1)).unwrap().unwrap();
    c.migrate(temp.path()).unwrap();
    assert_ne!(c.root().unwrap().dir, old.dir);
    assert_eq!(fs::read(&before.path).unwrap(), bytes);
    assert_eq!(c.read(key(1)).unwrap().unwrap().data, bytes);
}
#[test]
fn a2_digest_and_commit_fault_keep_source() {
    let (tmp, c) = sandbox();
    c.put(key(1), 0, b"abc").unwrap();
    let old = c.root().unwrap();
    let path = c.read(key(1)).unwrap().unwrap().path.clone();
    fs::write(&path, b"bad").unwrap();
    assert_eq!(c.migrate(tmp.path()), Err(IO));
    assert_eq!(c.root().unwrap().dir, old.dir);
    fs::write(&path, b"abc").unwrap();
    c.query(|db,_|{db.execute_batch("CREATE TRIGGER reject_switch BEFORE UPDATE OF path ON preview_root BEGIN SELECT RAISE(ABORT,'fault'); END;")?;Ok(())}).unwrap();
    assert_eq!(c.migrate(tmp.path()), Err(STALE));
    assert_eq!(c.root().unwrap().dir, old.dir);
    assert_eq!(c.read(key(1)).unwrap().unwrap().data, b"abc");
}
#[test]
fn a3_shared_cover_preview_recheck_and_actual_bytes() {
    let (_tmp, c) = sandbox();
    let file = c.download.join("formal");
    fs::write(&file, b"formal").unwrap();
    c.query(|db,_|{db.execute_batch("INSERT INTO catalog_roots VALUES(1,'offline',1);INSERT INTO catalog_groups(id,account,peer) VALUES(1,1,-1);INSERT INTO catalog_items VALUES(1,1,1,0,1,'video','title','origin','v1','normal');")?;Ok(())}).unwrap();
    let mut second = key(1);
    second.peer = "-2".into();
    c.put(key(1), 0, b"shared").unwrap();
    c.put(second.clone(), 0, b"shared").unwrap();
    c.put(key(2), 0, b"solo").unwrap();
    let playing = c.read(second.clone()).unwrap().unwrap();
    let usage = c.usage().unwrap();
    assert_eq!(
        (
            usage.total,
            usage.managed,
            usage.common,
            usage.index_payload
        ),
        (10, 10, 6, 24)
    );
    assert_eq!(usage.rows.iter().map(|r| r.shared).sum::<u64>(), 12);
    assert_eq!(
        usage
            .rows
            .iter()
            .find(|r| r.category == "cover")
            .unwrap()
            .bytes,
        4
    );
    let sum = |dir: &Path| {
        fs::read_dir(dir)
            .unwrap()
            .map(|p| p.unwrap().metadata().unwrap().len())
            .sum::<u64>()
    };
    assert_eq!(sum(&usage.directory), 10);
    let plan = c.cleanup(scope(), None).unwrap();
    assert_eq!((plan.count, plan.bytes, plan.busy), (2, 4, 0));
    assert_eq!(sum(&usage.directory), 10);
    c.cleanup(scope(), Some(plan.token)).unwrap();
    assert_eq!(sum(&usage.directory), 6);
    assert_eq!(playing.data, b"shared");
    assert!(c.read(key(1)).unwrap().is_none());
    assert!(c.read(second).unwrap().is_some());
    assert_eq!(fs::read(file).unwrap(), b"formal");
    let index = |u: &Usage| {
        u.rows
            .iter()
            .find(|r| r.category == "index")
            .map(|r| (r.bytes, r.count))
    };
    assert_eq!(index(&usage), Some((24, 1)));
    assert_eq!(index(&c.usage().unwrap()), index(&usage));
    let all = Scope {
        peer: None,
        categories: vec!["cover".into()],
    };
    let plan = c.cleanup(all.clone(), None).unwrap();
    assert_eq!((plan.busy, plan.bytes), (1, 0));
    drop(playing);
    assert!(c.cleanup(all, Some(plan.token)).is_err());
}
#[test]
fn a4_missing_is_local_and_escape_is_rejected() {
    let (_tmp, c) = sandbox();
    c.put(key(1), 0, b"one").unwrap();
    c.put(key(2), 0, b"two").unwrap();
    let path = c.read(key(1)).unwrap().unwrap().path.clone();
    fs::remove_file(path).unwrap();
    assert!(c.read(key(1)).unwrap().is_none());
    assert_eq!(c.read(key(2)).unwrap().unwrap().data, b"two");
    assert_eq!(c.migrate(&c.download), Err(IO));
    assert!(Cache::open(c.db.clone(), 2, c.base.clone(), c.download.clone()).is_err());
    c.query(|db, _| {
        db.execute(
            "UPDATE preview_blob SET filename='../download/formal' WHERE digest=?",
            [hex(&Sha256::digest(b"two"))],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(c.read(key(2)).unwrap().is_none());
    assert!(c.cleanup(scope(), None).is_err());
}
#[test]
fn a4_concurrent_new_reference_invalidates_token() {
    let (_tmp, c) = sandbox();
    let c = Arc::new(c);
    c.put(key(1), 0, b"one").unwrap();
    let preview = c.cleanup(scope(), None).unwrap();
    let other = c.clone();
    std::thread::spawn(move || {
        let mut k = key(2);
        k.peer = "-2".into();
        other.put(k, 0, b"one").unwrap()
    })
    .join()
    .unwrap();
    assert_eq!(c.cleanup(scope(), Some(preview.token)).unwrap_err(), STALE);
    assert!(c.read(key(1)).unwrap().is_some());
    assert_eq!(c.cleanup(scope(), None).unwrap().bytes, 0);
}
#[test]
fn a4_negative_sql_values_and_range_overflow_fail_closed() {
    let (_tmp, c) = sandbox();
    assert_eq!(c.put(key(1), i64::MAX as u64, b"x"), Err(INVALID));
    c.put(key(1), 0, b"x").unwrap();
    c.query(|db, _| {
        db.execute("UPDATE preview_ref SET valid_start=-1", [])?;
        Ok(())
    })
    .unwrap();
    assert!(c.read(key(1)).is_err());
    c.query(|db, _| {
        db.execute("UPDATE preview_blob SET bytes=-1", [])?;
        Ok(())
    })
    .unwrap();
    assert!(c.usage().is_err());
}
#[test]
fn a4_download_receipt_and_login_epoch_protect_confirmation() {
    let (_tmp, c) = sandbox();
    c.put(key(1), 0, b"safe").unwrap();
    let plan = c.cleanup(scope(), None).unwrap();
    let path = c.read(key(1)).unwrap().unwrap().path.clone();
    let saved = path.clone();
    c.query(move|db,_|{db.execute("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) VALUES(1,'-1',1,'fixture',?,4,?,0,0)",(saved.to_str().unwrap(),"a".repeat(64)))?;Ok(())}).unwrap();
    assert_eq!(c.cleanup(scope(), Some(plan.token)).unwrap_err(), IO);
    assert_eq!(fs::read(&path).unwrap(), b"safe");
    c.query(|db, _| {
        db.execute("DELETE FROM receipts", [])?;
        db.execute("UPDATE login_generation SET generation=generation+1", [])?;
        Ok(())
    })
    .unwrap();
    assert!(c.read(key(1)).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"safe");
}

mod production;
mod progressive;

#[test]
fn migration_parks_between_chunks_without_blocking_preview() {
    use crate::storage::sync_center::{
        Action,
        activity::{PAUSE_AT, test_control},
    };
    let (tmp, c) = sandbox();
    let bytes = vec![9; 300000];
    c.put(key(1), 0, &bytes).unwrap();
    let old = c.root().unwrap();
    let root = c.download.to_str().unwrap();
    std::thread::scope(|threads| {
        let copy = threads.spawn(|| {
            PAUSE_AT.set(Some(131072));
            c.migrate(tmp.path())
        });
        let snap = test_control(root, "migration", Action::Pause);
        let read = c.read(key(1));
        let during = c.root();
        let resumed = test_control(root, "migration", Action::Resume);
        copy.join().unwrap().unwrap();
        assert_eq!(snap["done"], 131072);
        assert_eq!(snap["total"], 300000);
        assert_eq!(resumed["done"], snap["done"]);
        assert_eq!(during.unwrap().dir, old.dir);
        assert_eq!(read.unwrap().unwrap().data, bytes);
    });
    assert_ne!(c.root().unwrap().dir, old.dir);
    assert_eq!(c.read(key(1)).unwrap().unwrap().data, bytes);
}
