use super::*;
use crate::storage::playback::{Limit, Mode, Phase, Sample};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;

struct Library {
    dir: tempfile::TempDir,
    path: PathBuf,
    shared: Mutex<Dispatcher>,
}
impl Library {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, dir.path()).unwrap();
        let root = dir.path().to_str().unwrap().to_string();
        db.call(move |c| {
            c.execute("INSERT INTO workspace_roots VALUES(1,?)", [root])?;
            Ok(())
        })
        .unwrap();
        let start = Instant::now() - Duration::from_secs(60);
        let mut d = Dispatcher::new(start);
        d.signal(&db, 1, 2, Signal::Activity, start).unwrap();
        let status = d.signal(&db, 1, 2, Signal::Tick, Instant::now()).unwrap();
        assert!(status.idle);
        assert_eq!(status.queued, 0);
        Self {
            dir,
            path,
            shared: Mutex::new(d),
        }
    }
    fn db(&self) -> Store {
        Store::open(&self.path).unwrap()
    }
    fn add(&self, n: i64) {
        let db = self.db();
        let root = self.dir.path().to_str().unwrap().to_string();
        let name = format!("{n}.mp4");
        let data = vec![n as u8; 524288];
        let file = self.dir.path().join(&name);
        fs::write(&file, &data).unwrap();
        db.enqueue_legacy_fixture(1,root.clone(),vec![json!({"peer":(-n).to_string(),"message_id":1,"media_id":format!("document:{n}"),"size":data.len(),"path":name})]).unwrap();
        let job = db.claim_next(1, root).unwrap().unwrap();
        let digest: String = Sha256::digest(&data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert!(db.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":data.len(),"sha256":digest,"reused":0,"ms":1})).unwrap());
    }
    fn count(&self) -> (i64, i64) {
        self.db().call(|c| Ok(c.query_row("SELECT count(*),coalesce((SELECT cursor FROM video_progress),0) FROM video_sources",[],|r|Ok((r.get(0)?,r.get(1)?)))?)).unwrap()
    }
    fn take(&self) -> Batch<'_> {
        Batch::claim(&self.shared, 1, 2, Instant::now()).unwrap()
    }
    fn run(&self) -> Outcome<usize> {
        let mut b = self.take();
        b.result = b.run(&self.db(), &self.path, || Ok(self.dir.path().to_owned()));
        b.result
    }
}
#[test]
fn no_history_real_files_restart_and_throttle() {
    let f = Library::new();
    for n in 1..=3 {
        f.add(n)
    }
    assert_eq!(f.count(), (0, 0));
    assert_eq!(f.run(), Ok(2));
    assert_eq!(f.count(), (2, 2));
    assert!(Batch::claim(&f.shared, 1, 2, Instant::now()).is_none());
    let restart = || {
        let t = Instant::now() - Duration::from_secs(60);
        let mut d = Dispatcher::new(t);
        d.signal(&f.db(), 1, 2, Signal::Activity, t).unwrap();
        *f.shared.lock().unwrap() = d;
    };
    restart();
    assert_eq!(f.run(), Ok(1));
    assert_eq!(f.count(), (3, 3));
    restart();
    assert_eq!(f.run(), Ok(0));
    assert_eq!(f.count(), (3, 0));
    assert!(Batch::claim(&f.shared, 1, 2, Instant::now() + Duration::from_secs(290)).is_none());
    eprintln!("P5 queued=0 bytes=3x524288 rows=2+1+0 cursor=2,3,0 empty-cooldown>290s");
}
#[test]
fn concurrent_claims_stop_activity_and_playback() {
    let f = Library::new();
    let t = f.shared.lock().unwrap().last;
    assert!(Batch::claim(&f.shared, 1, 2, t + Duration::from_secs(59)).is_none());
    assert!(Batch::claim(&f.shared, 1, 3, Instant::now()).is_none());
    let b = f.take();
    std::thread::scope(|s| {
        for _ in 0..8 {
            s.spawn(|| assert!(Batch::claim(&f.shared, 1, 2, Instant::now()).is_none()));
        }
    });
    let mut d = f.shared.lock().unwrap();
    let now = Instant::now();
    let sample = |seq, phase| Sample {
        session: "fixture".into(),
        seq,
        phase,
        buffered: 10.,
        reserve: None,
    };
    d.report(sample(1, Phase::Playing), now).unwrap();
    assert!(!ready(&d, 1, 2, now));
    let later = now + Duration::from_secs(3);
    d.report(sample(2, Phase::Playing), later).unwrap();
    assert_eq!(d.pressure(later), Pressure::Stable);
    assert!(!ready(&d, 1, 2, later));
    d.report(sample(3, Phase::Ended), later).unwrap();
    assert!(ready(&d, 1, 2, later));
    drop(d);
    assert!(!b.live());
    drop(b);
    for op in 0..4 {
        let f = Library::new();
        let b = f.take();
        let mut d = f.shared.lock().unwrap();
        match op {
            0 => d.activity(now),
            1 => d.cancel(-1),
            2 => d.configure(
                Limit {
                    mode: Mode::Off,
                    kib: 0,
                },
                now,
            ),
            _ => {
                d.signal(&f.db(), 1, 2, Signal::Stop, now).unwrap();
            }
        }
        drop(d);
        assert!(!b.live());
    }
}
#[test]
fn revoke_between_hash_and_commit_rolls_back() {
    let f = Library::new();
    f.add(1);
    let b = f.take();
    let db = f.db();
    install(&db, 1, 2, f.dir.path(), b.cancelled.clone()).unwrap();
    let flag = b.cancelled.clone();
    let result = db.call(move |c| {
        let tx = c.transaction()?;
        tx.execute("INSERT INTO video_progress VALUES(1,'fixture',7)", [])?;
        flag.store(true, Ordering::Release);
        tx.commit()?;
        Ok(())
    });
    assert!(result.is_err());
    assert_eq!(f.count(), (0, 0));
}
#[test]
fn scope_permission_cooling_and_epoch_fences() {
    for sql in [
        "UPDATE login_generation SET generation=generation+1",
        "UPDATE catalog_roots SET epoch=epoch+1",
        "UPDATE workspace_roots SET root='other'",
        "INSERT INTO tracked_groups(account,peer,dialog,sort_key,permission) VALUES(1,-1,'{}',1,'lost')",
        "UPDATE idle_bandwidth SET mode='off'",
        "INSERT INTO platform_wait VALUES(1,unixepoch()+60)",
    ] {
        let f = Library::new();
        f.add(1);
        let db = f.db();
        let b = f.take();
        install(&db, 1, 2, f.dir.path(), b.cancelled.clone()).unwrap();
        let calls = Cell::new(0);
        let result = db.backfill_features(1, f.dir.path().to_str().unwrap(), 2, || {
            calls.set(calls.get() + 1);
            if calls.get() == 4 {
                f.db()
                    .call(move |c| {
                        c.execute_batch(sql)?;
                        Ok(())
                    })
                    .unwrap();
            }
            false
        });
        assert!(calls.get() >= 4);
        assert!(result.is_err());
        assert_eq!(f.count(), (0, 0));
        assert!(!valid(&db).unwrap());
    }
}
#[test]
fn revoked_peer_does_not_starve_legacy_receipts() {
    let f = Library::new();
    f.add(1);
    f.add(2);
    f.db().call(|c|{c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key,permission) VALUES(1,-1,'{}',1,'lost')")?;Ok(())}).unwrap();
    assert_eq!(f.run(), Ok(1));
    assert_eq!(f.count(), (1, 2));
}

#[test]
fn disk_error_backoff_does_not_consume_history() {
    let f = Library::new();
    f.add(1);
    let db = f.db();
    db.call(|c| {
        c.execute_batch(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',1)",
        )?;
        Ok(())
    })
    .unwrap();
    let now = Instant::now();
    assert_eq!(
        f.shared
            .lock()
            .unwrap()
            .signal(&db, 1, 2, Signal::Tick, now)
            .unwrap()
            .queued,
        1
    );
    let mut b = f.take();
    b.result = b.run(&db, Path::new("relative"), || Ok(f.dir.path().to_owned()));
    assert!(b.result.is_err());
    drop(b);
    assert_eq!(f.count(), (0, 0));
    assert!(Batch::claim(&f.shared, 1, 2, now + Duration::from_secs(59)).is_none());
    let mut d = f.shared.lock().unwrap();
    assert!(d.warning.is_some());
    assert_eq!(
        d.claim(&db, now, |_, _| true).unwrap().unwrap().work(),
        Work::First
    );
}
