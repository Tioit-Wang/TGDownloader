use super::*;
use serde_json::json;
use std::fs;
struct Fixture {
    db: Store,
    root: String,
    row: Value,
    copy: PathBuf,
    leases: LocalPlayback,
    _temp: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("index.db")).unwrap();
        let dir = tmp.path().join("media");
        fs::create_dir_all(dir.join("copies")).unwrap();
        let root = dir.to_str().unwrap().to_owned();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &dir).unwrap();
        db.enqueue_legacy_fixture(1,root.clone(),vec![json!({"peer":"-11","message_id":7,"media_id":"video:22","size":6,"path":"source.mp4"})]).unwrap();
        let job = db.claim_next(1, root.clone()).unwrap().unwrap();
        let id = job.id;
        let source = dir.join("source.mp4");
        let copy = dir.join("copies/saved.mp4");
        for p in [&source, &copy] {
            fs::write(p, b"abcdef").unwrap();
        }
        let hash: String = Sha256::digest(b"abcdef")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert!(db.complete_job(job,json!({"file":source.canonicalize().unwrap(),"bytes":6,"sha256":hash,"ms":1,"reused":0})).unwrap());
        let copy = copy.canonicalize().unwrap();
        let dest = copy.to_str().unwrap().to_owned();
        let finished:i64=db.call(move|c|{
            c.execute("INSERT INTO sharing_entities(account,path,bytes,digest) VALUES(1,?,6,?)",params![dest,hash])?;
            c.execute("INSERT INTO media_copies(account,root,task_id,peer,message,media,source_path,source_generation,attempt,receipt_copy,path,relative,bytes,digest)
            SELECT account,task_root,local_id,peer,message,media,path,1,attempt,receipt_copy,?,'copies/saved.mp4',bytes,digest FROM catalog_completed WHERE local_id=?",params![dest,id])?;
            Ok(c.query_row("SELECT json_extract(receipt_copy,'$[4]') FROM catalog_completed WHERE local_id=?",[id],|r|r.get(0))?)
        }).unwrap();
        let row = json!({"id":id,"peer":"-11","message":7,"media_id":"video:22","bytes":6,"finished":finished});
        Self {
            db,
            root,
            row,
            copy,
            leases: LocalPlayback::default(),
            _temp: tmp,
        }
    }
    fn query(&self) -> Value {
        self.db
            .duplicate_page(1, &self.root, &self.row, &self.leases)
            .unwrap()
    }
    fn id(&self) -> i64 {
        self.query()["exact"][0]["row"]["id"].as_i64().unwrap()
    }
    fn read(&self, id: i64, user: i64, root: &str) -> Option<Reply> {
        let req = Request::builder()
            .uri(format!("/{id}"))
            .header("origin", ORIGIN)
            .header("range", "bytes=1-3")
            .body(vec![])
            .unwrap();
        assert!(access(&req, false).is_none());
        let (key, origin) = access(&req, true)?;
        self.leases.read(&self.db, user, root, key, origin, &req)
    }
    fn denied(&self, id: i64) {
        assert!(self.read(id, 1, &self.root).is_none());
        assert!(
            self.leases
                .copy_folder(&self.db, 1, &self.root, id, |_| panic!())
                .is_err()
        );
    }
}
#[test]
fn exact_hot_lookup_range_and_folder() {
    let f = Fixture::new();
    f.db.query_bytes_for_test();
    let result = f.query();
    let cold = f.db.query_bytes_for_test();
    assert_eq!(cold, 12);
    assert_eq!(result["exact"].as_array().unwrap().len(), 1);
    let row = &result["exact"][0]["row"];
    for k in ["peer", "message", "media_id", "bytes"] {
        assert_eq!(row[k], f.row[k]);
    }
    assert_eq!(row["copy"], true);
    assert_eq!(row["name"], "saved.mp4");
    let id = row["id"].as_i64().unwrap();
    assert!((COPY_BASE..1 << 52).contains(&id));
    assert!(f.db.local_duplicates(1, &f.root, row).is_err());
    assert!(!result.to_string().contains("copies/"));
    let other = f.id();
    assert_ne!(other, id);
    assert_eq!(f.db.query_bytes_for_test(), 0);
    fs::remove_file(Path::new(&f.root).join("source.mp4")).unwrap();
    let reply = f.read(id, 1, &f.root).unwrap();
    assert_eq!(reply.status(), 206);
    assert_eq!(reply.body(), b"bcd");
    assert_eq!(reply.headers()["content-range"], "bytes 1-3/6");
    f.leases
        .copy_folder(&f.db, 1, &f.root, id, |p| {
            assert_eq!(Some(p), f.copy.parent());
            Ok(())
        })
        .unwrap();
    f.leases.release(id);
    f.denied(id);
    f.leases
        .copies
        .lock()
        .unwrap()
        .get_mut(&other)
        .unwrap()
        .used -= COPY_TTL;
    f.denied(other);
    println!(
        "FIXTURE exact=1 cold=12B hot=0B source_removed range=206 1-3/6 folder=copy-parent release+expiry=denied"
    );
}
#[test]
fn changed_missing_and_replaced() {
    let f = Fixture::new();
    let id = f.id();
    fs::rename(&f.copy, f.copy.with_extension("old")).unwrap();
    fs::write(&f.copy, b"abcdef").unwrap();
    f.denied(id);
    let new = f.id();
    fs::write(&f.copy, b"XXXXXX").unwrap();
    f.denied(new);
    for state in ["changed", "missing"] {
        let r = f.query();
        assert_eq!(r["exact"], json!([]));
        assert_eq!(r["missing"], 1);
        assert_eq!(r["unavailable"][0]["status"], state);
        f.denied(r["unavailable"][0]["row"]["id"].as_i64().unwrap());
        if state == "changed" {
            fs::remove_file(&f.copy).unwrap();
        }
    }
    println!("FIXTURE same-content replacement stale; changed+missing exact=0 actions=denied");
}
#[test]
fn account_root_generation_and_detach() {
    let f = Fixture::new();
    let id = f.id();
    assert!(f.db.local_duplicates(2, &f.root, &f.row).is_err());
    assert!(f.read(id, 2, &f.root).is_none());
    assert!(f.read(id, 1, "other").is_none());
    assert!(
        f.leases
            .copy_folder(&f.db, 2, &f.root, id, |_| panic!())
            .is_err()
    );
    for sql in [
        "UPDATE login_generation SET generation=generation+1",
        "UPDATE catalog_roots SET epoch=epoch+1",
        "UPDATE sharing_entities SET generation=generation+1",
        "DELETE FROM media_copies",
    ] {
        let current = f.id();
        f.db.call(move |c| {
            c.execute_batch(sql)?;
            Ok(())
        })
        .unwrap();
        f.denied(current);
    }
    assert_eq!(f.query()["exact"], json!([]));
    println!("FIXTURE account+root+login+epoch+entity+detach denied");
}
