use super::*;
use sha2::{Digest, Sha256};
use std::sync::{
    Barrier,
    atomic::{AtomicU64, Ordering},
};
const FLOOR: u64 = 5 * GIB;
#[test]
fn creating_output_parent_resamples_but_removing_it_stops_the_write() {
    let tmp = tempfile::tempdir().unwrap();
    let parent = tmp.path().join("group");
    let target = parent.join("clip.mp4");
    let mut calls = 0;
    let (volume, free) = probe_space(&target, |_| {
        calls += 1;
        if calls == 1 {
            std::fs::create_dir(&parent).unwrap();
            return Ok(200);
        }
        Ok(100)
    })
    .unwrap();
    assert_eq!((calls, free), (2, 100));
    assert_eq!(volume, identity(&parent.canonicalize().unwrap()).unwrap());
    assert_eq!(
        probe_space(&target, |_| {
            std::fs::remove_dir(&parent).unwrap();
            Ok(100)
        }),
        Err(LOST)
    );
}

#[test]
fn policy_roundtrip_real_volume_and_unknown() {
    let tmp = tempfile::tempdir().unwrap();
    let dbpath = tmp.path().join("db");
    let db = Store::open(&dbpath).unwrap();
    assert_eq!(db.volume_reserve(None), Ok(FLOOR));
    for n in [0, 8193, u64::MAX] {
        assert!(db.volume_reserve(Some(n)).is_err());
    }
    assert_eq!(db.volume_reserve(Some(8192)), Ok(8192 * GIB));
    drop(db);
    let db = Store::open(&dbpath).unwrap();
    assert_eq!(db.volume_reserve(None), Ok(8192 * GIB));
    assert_eq!(db.volume_reserve(Some(1)), Ok(GIB));
    let real = status(&db, tmp.path(), 0).unwrap();
    std::fs::create_dir(tmp.path().join("a")).unwrap();
    assert_eq!(
        real.volume,
        status(&db, &tmp.path().join("a/file"), 0).unwrap().volume
    );
    assert!(!real.volume.is_empty());
    assert!(status(&db, Path::new("relative"), 0).is_err());
    assert!(Lease::with_probe(&db, tmp.path(), 1, |_| Err(UNKNOWN)).is_err());
    db.call(|c| {
        c.execute("DELETE FROM volume_policy", [])?;
        Ok(())
    })
    .unwrap();
    assert!(status(&db, tmp.path(), 0).is_err());
}
#[test]
fn warning_then_refuse_at_floor_preserves_content() {
    static FREE: AtomicU64 = AtomicU64::new(FLOOR + GIB + 10);
    fn sample(_: &Path) -> Result<(String, u64)> {
        Ok(("A1".into(), FREE.load(Ordering::SeqCst)))
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    let path = tmp.path().join("output");
    std::fs::write(&path, b"abc").unwrap();
    let (mut lease, state) = Lease::with_probe(&db, &path, 9, sample).unwrap();
    assert!(!state.warning);
    FREE.store(FLOOR + 10, Ordering::SeqCst);
    assert!(lease.check(&db, 4).unwrap().warning);
    lease.written(4).unwrap();
    FREE.store(FLOOR + 6, Ordering::SeqCst);
    assert_eq!(lease.check(&db, 5).unwrap().committed, 5);
    assert!(lease.check(&db, 6).is_err());
    FREE.store(FLOOR, Ordering::SeqCst);
    assert_eq!(lease.check(&db, 1).unwrap_err(), LOW);
    drop(lease);
    assert!(matches!(Lease::with_probe(&db, &path, 0, sample), Err(LOW)));
    assert!(matches!(Lease::with_probe(&db, &path, 1, sample), Err(LOW)));
    let hash = Sha256::digest(std::fs::read(path).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert_eq!(
        hash,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    println!(
        "A1: free=5GiB+1GiB+10 -> +10 warning -> +6 committed=5 -> floor denied; sha256={hash}"
    );
}
#[test]
fn simultaneous_shared_budget_and_other_volume() {
    fn sample(p: &Path) -> Result<(String, u64)> {
        Ok((
            if p == Path::new("other") {
                "A2b"
            } else {
                "A2a"
            }
            .into(),
            FLOOR + 100,
        ))
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    let barrier = Barrier::new(3);
    let attempt = |p: &str| {
        barrier.wait();
        let lease = Lease::with_probe(&db, Path::new(p), 60, sample);
        barrier.wait();
        lease.is_ok()
    };
    std::thread::scope(|s| {
        let a = s.spawn(|| attempt("first"));
        let b = s.spawn(|| attempt("second"));
        assert!(attempt("other"));
        assert_ne!(a.join().unwrap(), b.join().unwrap());
    });
    for p in ["first", "second", "other"] {
        let (_lease, state) = Lease::with_probe(&db, Path::new(p), 100, sample).unwrap();
        assert_eq!(state.committed, 0);
    }
    println!(
        "A2: headroom=100; same volume 60+60 admitted=1, other 60 admitted=1; after drop 0 held, 100 admitted on each"
    );
}
