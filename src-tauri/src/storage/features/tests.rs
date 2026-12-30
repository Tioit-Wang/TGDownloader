mod transcode;
use super::*;
use std::{cell::Cell, fs};
struct Fixture {
    db: Store,
    root: String,
    tmp: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("media");
        fs::create_dir(&dir).unwrap();
        let db = Store::open(&tmp.path().join("index.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &dir).unwrap();
        let root = dir.to_str().unwrap().to_owned();
        Self { db, root, tmp }
    }
    fn add(&self, n: i64, version: i64, data: &[u8]) -> Value {
        self.add_file(
            n,
            version,
            data,
            "mp4",
            json!({"duration":30,"width":1280,"height":720,"codec":"avc1"}),
        )
    }
    fn add_file(&self, n: i64, version: i64, data: &[u8], ext: &str, mut meta: Value) -> Value {
        let peer = -n;
        let media = format!("document:{n}");
        let name = format!("{n}.{ext}");
        let path = Path::new(&self.root).join(&name);
        fs::write(&path, data).unwrap();
        let size = data.len() as i64;
        meta["media_id"] = json!(media);
        meta["size"] = json!(size);
        let row = json!({"peer":peer.to_string(),"message_id":1,"media_id":media,"size":size,"path":name});
        self.db
            .enqueue_legacy_fixture(1, self.root.clone(), vec![row])
            .unwrap();
        let job = self.db.claim_next(1, self.root.clone()).unwrap().unwrap();
        let id = job.id;
        let receipt = json!({"file":path.canonicalize().unwrap(),"bytes":size,"sha256":hex(&Sha256::digest(data)),"reused":0,"ms":1});
        assert!(self.db.complete_job(job, receipt).unwrap());
        // Simulate an existing library even when the queue hook is already registered.
        self.db
            .call(|c| {
                c.execute_batch("DELETE FROM video_sources;DELETE FROM video_features;")?;
                Ok(())
            })
            .unwrap();
        self.db
            .call(move |c| {
                let version = format!("document:{version}");
                c.execute(
                    "INSERT INTO catalog_groups(id,account,peer) VALUES(?,1,?)",
                    [n, peer],
                )?;
                c.execute(
                    "INSERT INTO catalog_items VALUES(?,?,1,0,1,'video','','',?,'normal')",
                    params![n, n, version],
                )?;
                c.execute(
                    "INSERT INTO catalog_versions(resource,version) VALUES(?,?)",
                    params![n, version],
                )?;
                c.execute(
                    "INSERT INTO catalog_sources VALUES(?,?,?,?)",
                    params![n, version, media, format!("{}p", meta["height"])],
                )?;
                c.execute(
                    "INSERT INTO catalog_display VALUES(?,?,?)",
                    params![n, version, meta.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        rows(
            &self.db,
            &Scope::new(&self.db, 1, &self.root).unwrap(),
            0,
            Some(id),
            1,
        )
        .unwrap()[0]
            .src
            .row()
    }
    fn query(&self, row: &Value) -> Value {
        self.db.local_duplicates(1, &self.root, row).unwrap()
    }
    fn fill(&self) -> usize {
        self.db
            .backfill_features(1, &self.root, 64, || false)
            .unwrap()
    }
}
#[test]
fn three_groups_and_source_metadata() {
    let f = Fixture::new();
    let a = f.add(1, 1, b"abc");
    let b = f.add(2, 2, b"abc");
    let c = f.add(3, 1, b"def");
    let d = f.add(4, 4, b"ghi");
    f.db.index_completed(1, &f.root, a["id"].as_i64().unwrap())
        .unwrap();
    assert_eq!(f.query(&a)["pending"], 3);
    assert_eq!(f.fill(), 4);
    let result = f.query(&a);
    for (group, row) in [("exact", b), ("otherQuality", c), ("similar", d)] {
        assert_eq!(result[group].as_array().unwrap().len(), 1, "{group}");
        let item = &result[group][0];
        assert_eq!(item["row"]["id"], row["id"]);
        assert_eq!(item["row"]["peer"], row["peer"]);
        assert_eq!(item["codec"], "avc1");
        assert_eq!(item["row"]["durationMs"], 30000);
        assert_eq!(item["width"], 1280);
        assert_eq!(item["height"], 720);
        assert!(item["evidence"][0].is_string());
    }
    assert!(!result.to_string().contains(&f.root));
    println!("FIXTURE exact=1 quality=1 similar=1 pending_before=3 1280x720 avc1 30000ms");
}
#[test]
fn weak_cached_cover_and_distinct_files() {
    let f = Fixture::new();
    let a = f.add(1, 1, b"aaa");
    let b = f.add(2, 2, b"bbb");
    black_cover(&f);
    f.db.call(|c| {
        c.execute("UPDATE catalog_display SET metadata=json_set(metadata,'$.duration',99) WHERE resource=2", [])?;
        Ok(())
    }).unwrap();
    check_weak_cover(&f, a, b);
}
fn black_cover(f: &Fixture) {
    let dir = f.tmp.path().join("cache");
    fs::create_dir(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    let mut data = std::io::Cursor::new(Vec::new());
    image::GrayImage::new(32, 24)
        .write_to(&mut data, image::ImageFormat::Jpeg)
        .unwrap();
    let data = data.into_inner();
    let sha = hex(&Sha256::digest(&data));
    let name = format!("{}.bin", "a".repeat(32));
    fs::write(dir.join(&name), &data).unwrap();
    let s = Scope::new(&f.db, 1, &f.root).unwrap();
    let keys = rows(&f.db, &s, 0, None, 10)
        .unwrap()
        .into_iter()
        .map(|r| {
            crate::media::duplicates::cover(
                1,
                &f.root,
                r.src.id,
                &r.src.path,
                u64::try_from(r.src.bytes).unwrap(),
                &r.src.digest,
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    f.db.call(move |c| {
        c.execute(
            "INSERT INTO preview_root(account,path) VALUES(1,?)",
            [dir.to_str().unwrap()],
        )?;
        c.execute(
            "INSERT INTO preview_blob VALUES(1,?,?,?)",
            params![sha, name, data.len() as i64],
        )?;
        for key in keys {
            c.execute(
                "INSERT INTO preview_ref VALUES(1,'local',?,'cover','jpeg',?,0)",
                params![key, sha],
            )?;
        }
        Ok(())
    })
    .unwrap();
}
fn check_weak_cover(f: &Fixture, a: Value, b: Value) {
    f.fill();
    let result = f.query(&a);
    assert_eq!(result["exact"], json!([]));
    let other = &result["similar"][0];
    assert_eq!(other["row"]["id"], b["id"]);
    assert!(other["evidence"].to_string().contains("距离 0"));
    assert!(other["evidence"].to_string().contains("证据不足"));
    assert_ne!(other["row"]["name"], a["name"]);
    println!("FIXTURE black JPEG dHash distance=0 exact=0 weak=1 different local IDs");
}
#[test]
fn interrupted_replace_then_two_warm_queries() {
    let f = Fixture::new();
    let a = f.add(1, 1, &vec![1; 600000]);
    let b = f.add(2, 2, &vec![1; 600000]);
    READ.set(0);
    let stopped = Cell::new(false);
    let done =
        f.db.backfill_features(1, &f.root, 4, || {
            if READ.get() >= 262144 {
                stopped.set(true)
            }
            stopped.get()
        })
        .unwrap();
    assert_eq!(done, 0);
    assert_eq!(READ.get(), 262144);
    let path = Path::new(&f.root).join("1.mp4");
    fs::write(&path, vec![2; 600000]).unwrap();
    assert_eq!(f.fill(), 2);
    assert_eq!(f.query(&a)["target"]["status"], "changed");
    assert_eq!(f.query(&b)["exact"], json!([]));
    fs::write(&path, vec![1; 600000]).unwrap();
    READ.set(0);
    assert_eq!(f.query(&b)["exact"].as_array().unwrap().len(), 1);
    assert_eq!(READ.get(), 600000);
    READ.set(0);
    for _ in 0..2 {
        assert_eq!(f.query(&a)["exact"].as_array().unwrap().len(), 1)
    }
    assert_eq!(READ.get(), 0);
    println!(
        "FIXTURE cancelled=262144 interrupted_rows=0 resumed=2 changed_rehash=600000 warm_queries=2 warm_bytes=0"
    );
}
#[test]
fn identity_fences_and_path_escape() {
    let f = Fixture::new();
    let a = f.add(1, 1, b"abc");
    let mut stale = a.clone();
    stale["peer"] = json!("-9");
    assert!(f.db.local_duplicates(1, &f.root, &stale).is_err());
    assert!(f.db.local_duplicates(2, &f.root, &a).is_err());
    let s = Scope::new(&f.db, 1, &f.root).unwrap();
    let mut item = rows(&f.db, &s, 0, None, 1).unwrap().pop().unwrap();
    let outside = f.tmp.path().join("other.mp4");
    fs::write(&outside, b"abc").unwrap();
    let mut forged = item.src.clone();
    forged.path = outside.canonicalize().unwrap().to_str().unwrap().to_owned();
    assert!(open(&s, &forged).is_none());
    READ.set(0);
    let changed = Cell::new(false);
    let result = verify(&f.db, &s, &mut item, true, &|| {
        if READ.get() > 0 && !changed.replace(true) {
            f.db.catalog_select_root(1, Path::new(&f.root)).unwrap()
        }
        false
    });
    assert!(result.is_err());
    assert_eq!(
        f.db.call(
            |c| Ok(c.query_row("SELECT count(*) FROM video_features", [], |r| r
                .get::<_, i64>(0))?)
        )
        .unwrap(),
        0
    );
    fs::remove_file(Path::new(&f.root).join("1.mp4")).unwrap();
    assert_eq!(f.query(&a)["target"]["status"], "missing");
    println!(
        "FIXTURE wrong-account stale-row outside-root missing reselected-during-hash writes=0"
    );
}
#[test]
fn shared_entity_restart_and_tampered_relative() {
    let f = Fixture::new();
    let a = f.add(1, 1, b"abc");
    let b = f.add(2, 2, b"abc");
    f.db.call(|c|{
 let tx=c.transaction()?;
 tx.execute_batch("UPDATE receipts SET path=(SELECT path FROM receipts WHERE peer='-1') WHERE peer='-2';
 INSERT INTO sharing_bindings SELECT account,-2,message,media,path,digest,'1.mp4' FROM receipts WHERE peer='-2';
 UPDATE tasks SET receipt_path=(SELECT path FROM receipts WHERE peer='-2'),receipt_copy=(SELECT json_array(path,digest,reused,elapsed_ms,finished) FROM receipts WHERE peer='-2') WHERE peer=-2;")?;tx.commit()?;Ok(())}).unwrap();
    READ.set(0);
    assert_eq!(f.db.backfill_features(1, &f.root, 1, || false).unwrap(), 1);
    assert_eq!(READ.get(), 3);
    let other = Store::open(&f.tmp.path().join("index.db")).unwrap();
    assert_eq!(other.backfill_features(1, &f.root, 1, || false).unwrap(), 1);
    assert_eq!(READ.get(), 3);
    assert_eq!(other.backfill_features(1, &f.root, 1, || false).unwrap(), 0);
    assert_eq!(f.query(&a)["exact"][0]["row"]["id"], b["id"]);
    let third = f.add(3, 3, b"abc");
    assert_eq!(f.fill(), 3);
    fs::write(Path::new(&f.root).join("1.mp4"), b"xyz").unwrap();
    READ.set(0);
    let result = f.query(&third);
    assert_eq!(result["missing"], 2);
    assert_eq!(READ.get(), 3);
    fs::write(Path::new(&f.root).join("1.mp4"), b"abc").unwrap();
    assert_eq!(f.query(&third)["exact"].as_array().unwrap().len(), 2);
    f.db.call(|c| {
        c.execute("DELETE FROM sharing_bindings", [])?;
        Ok(())
    })
    .unwrap();
    assert_eq!(f.query(&b)["target"]["status"], "missing");
    assert_eq!(f.query(&a)["exact"][0]["row"]["id"], third["id"]);
    assert_eq!(f.query(&a)["exact"].as_array().unwrap().len(), 1);
    println!(
        "FIXTURE shared_sources=2 digest_bytes=3 reopened_cursor=1 forged_relative_rejected=1"
    );
}
#[test]
fn receipt_changed_during_hash_and_locked_file() {
    let f = Fixture::new();
    let a = f.add(1, 1, b"abc");
    let s = Scope::new(&f.db, 1, &f.root).unwrap();
    let mut item = rows(&f.db, &s, 0, None, 1).unwrap().pop().unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let _held = File::options()
            .read(true)
            .share_mode(0)
            .open(&item.src.path)
            .unwrap();
        assert_eq!(f.query(&a)["target"]["status"], "missing");
    }
    READ.set(0);
    let changed = Cell::new(false);
    let result = verify(&f.db, &s, &mut item, true, &|| {
        if READ.get() > 0 && !changed.replace(true) {
            f.db.call(|c| {
                c.execute("UPDATE tasks SET attempt=attempt+1", [])?;
                Ok(())
            })
            .unwrap()
        }
        false
    });
    assert!(result.is_err());
    assert_eq!(
        f.db.call(
            |c| Ok(c.query_row("SELECT count(*) FROM video_features", [], |r| r
                .get::<_, i64>(0))?)
        )
        .unwrap(),
        0
    );
    assert_eq!(f.query(&a)["target"]["status"], "ready");
    println!("FIXTURE stale_attempt_writes=0 retry=ready");
}

#[test]
fn paused_backfill_resumes_at_committed_cursor() {
    use crate::storage::sync_center::{
        Action,
        activity::{PAUSE_AT, test_control},
    };
    let f = Fixture::new();
    f.add(1, 1, b"one");
    f.add(2, 2, b"two");
    std::thread::scope(|threads| {
        let fill = threads.spawn(|| {
            PAUSE_AT.set(Some(1));
            f.fill()
        });
        let snap = test_control(&f.root, "dedup", Action::Pause);
        let count = f.db.call(|c| {
            Ok(c.query_row("SELECT count(*) FROM video_features", [], |r| {
                r.get::<_, i64>(0)
            })?)
        });
        let resumed = test_control(&f.root, "dedup", Action::Resume);
        assert_eq!(fill.join().unwrap(), 2);
        assert_eq!(count.unwrap(), 1);
        assert_eq!(snap["done"], 1);
        assert!(snap["total"].is_null());
        assert_eq!(resumed["done"], 1);
    });
    assert_eq!(f.fill(), 0);
}
