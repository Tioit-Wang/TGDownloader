use super::*;
use sha2::{Digest, Sha256};
use std::fs;
struct Fixture {
    db: Arc<Store>,
    c: Connection,
    s: Scope,
    _tmp: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("media");
        fs::create_dir(&dir).unwrap();
        let db = Arc::new(Store::open(&tmp.path().join("test.db")).unwrap());
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &dir).unwrap();
        let c = connection(&db, true).unwrap();
        let s = Scope::current(&c, 1, dir.to_str().unwrap()).unwrap();
        Self {
            db,
            c,
            s,
            _tmp: tmp,
        }
    }
    fn add(&self, peer: i64, msg: i64, relative: &str, data: &[u8]) -> i64 {
        let path = Path::new(&self.s.root).join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let owns = !path.exists();
        if owns {
            fs::write(&path, data).unwrap();
        }
        let digest = Sha256::digest(data)
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>();
        self.db.enqueue_legacy_fixture(1,self.s.root.clone(),vec![json!({"peer":peer.to_string(),"message_id":msg,"media_id":format!("document:{}",msg),"size":data.len(),"path":relative})]).unwrap();
        let job = self.db.claim_next(1, self.s.root.clone()).unwrap().unwrap();
        let id = job.id;
        assert!(self.db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"sha256":digest,"bytes":data.len(),"ms":1,"reused":0,"owns_file":owns})).unwrap());
        self.db.index_completed(1, &self.s.root, id).unwrap();
        id
    }
    fn shared(&self) {
        self.add(-1, 1, "a/one.mp4", b"abc");
        self.add(-2, 2, "a/one.mp4", b"abc");
        self.add(-1, 3, "b/two.mp4", b"abc");
    }
    fn scan(&mut self, range: Value) -> (Batch, Value) {
        scan::run(&mut self.c, &self.s, &range, &LocalPlayback::default()).unwrap()
    }
    fn plan(&mut self, remove: Value, mode: &str) -> Plan {
        let (b, _) = self.scan(json!({"kind":"all"}));
        plan::preview(
            &self.c,
            &b,
            &json!([{"group":0,"keep":3,"remove":remove}]),
            mode,
        )
        .unwrap()
    }
    fn count(&self) -> i64 {
        self.c
            .query_row("SELECT count(*) FROM receipts", [], |r| r.get(0))
            .unwrap()
    }
    fn check(&self, rel: &str) {
        assert_eq!(fs::read(Path::new(&self.s.root).join(rel)).unwrap(), b"abc")
    }
}
#[test]
fn shared_outside_group_is_protected() {
    let mut f = Fixture::new();
    f.shared();
    f.c.execute("UPDATE tasks SET favorite=1 WHERE peer=-2", [])
        .unwrap();
    let (batch, _) = f.scan(json!({"kind":"group","peer":"-1"}));
    assert!(
        plan::preview(
            &f.c,
            &batch,
            &json!([{"group":0,"keep":3,"remove":[2]}]),
            "files"
        )
        .is_err()
    );
    let plan = plan::preview(
        &f.c,
        &batch,
        &json!([{"group":0,"keep":3,"remove":[1]}]),
        "files",
    )
    .unwrap();
    assert_eq!(plan.summary()["estimatedBytes"], 0);
    assert_eq!(plan.summary()["entities"][0]["outsideRefs"], 1);
    let done = plan.execute(&mut f.c, |_, _| panic!()).unwrap();
    assert_eq!(done["items"][0]["status"], "protected");
    assert_eq!(f.count(), 2);
    f.check("a/one.mp4");
    assert_eq!(
        f.c.query_row("SELECT favorite FROM tasks WHERE peer=-2", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}
#[test]
fn preview_cancel_and_entity_release() {
    for mode in ["records", "files"] {
        let mut f = Fixture::new();
        f.shared();
        let p = f.plan(json!([1, 2]), mode);
        let expected = if mode == "records" { 0 } else { 3 };
        assert_eq!(p.summary()["estimatedBytes"], expected);
        assert_eq!(p.summary()["entities"].as_array().unwrap().len(), 1);
        drop(p);
        assert_eq!(f.count(), 3);
        f.check("a/one.mp4");
        let p = f.plan(json!([1, 2]), mode);
        let result = p.execute(&mut f.c, files::remove).unwrap();
        assert_eq!(result["releasedBytes"], expected, "{result}");
        assert_eq!(result["items"][1]["releasedBytes"], 0);
        assert_eq!(f.count(), 1);
        f.check("b/two.mp4");
        assert_eq!(
            Path::new(&f.s.root).join("a/one.mp4").exists(),
            mode == "records"
        );
    }
}
#[test]
fn reject_changed_edges_replacement_and_replay() {
    let mut f = Fixture::new();
    f.shared();
    let p = f.plan(json!([1, 2]), "files");
    let token = PLANS.put(&f.db, p).unwrap();
    let p = PLANS.get(&f.db, &token, true).unwrap();
    assert!(PLANS.get(&f.db, &token, true).is_err());
    let other = connection(&f.db, true).unwrap();
    other.execute("INSERT INTO receipts SELECT account,'-8',message,media,path,bytes,digest,reused,elapsed_ms,finished FROM receipts WHERE peer='-2'",[]).unwrap();
    assert_eq!(p.execute(&mut f.c, files::remove), Err(STALE));
    assert_eq!(f.count(), 4);
    f.check("a/one.mp4");
    let p = f.plan(json!([1]), "records");
    let path = Path::new(&f.s.root).join("a/one.mp4");
    fs::rename(&path, path.with_extension("old")).unwrap();
    fs::write(&path, b"abc").unwrap();
    assert_eq!(p.execute(&mut f.c, files::remove), Err(STALE));
    assert_eq!(f.count(), 4);
}
#[test]
fn busy_keeps_records_and_blocks_writers() {
    let mut f = Fixture::new();
    f.shared();
    let p = f.plan(json!([1, 2]), "files");
    let other = connection(&f.db, true).unwrap();
    other.busy_timeout(Duration::ZERO).unwrap();
    let result = p
        .execute(&mut f.c, |_, _| {
            let error = other
                .execute("UPDATE receipts SET reused=0", [])
                .unwrap_err();
            assert_eq!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            Err("占用")
        })
        .unwrap();
    assert_eq!(result["releasedBytes"], 0);
    assert_eq!(result["items"][0]["reason"], "占用");
    assert_eq!(f.count(), 3);
    f.check("a/one.mp4");
}
#[test]
fn complete_scope_crosses_page_boundary() {
    let mut f = Fixture::new();
    f.shared();
    for i in 4..=128 {
        f.add(-3, i, &format!("buffer/{i}.mp4"), &i.to_le_bytes());
    }
    f.add(-2, 129, "a/sub/last.mp4", b"abc");
    for (range, want) in [
        (json!({"kind":"all"}), vec![1, 2, 3, 129]),
        (json!({"kind":"group","peer":"-2"}), vec![2, 129]),
        (json!({"kind":"directory","directory":"a"}), vec![1, 2, 129]),
    ] {
        let (b, answer) = f.scan(range);
        assert_eq!(b.groups[0].iter().copied().collect::<Vec<_>>(), want);
        assert_eq!(answer["groups"][0]["kind"], "exact");
    }
}

#[test]
fn categories_recommend_resolution_without_transitive_similarity() {
    let mut f = Fixture::new();
    for i in 1..=5 {
        let data = if i == 5 { 1 } else { i };
        f.add(-i, i, &format!("v{i}.mp4"), &[data as u8]);
    }
    for i in 1..=2 {
        f.c.execute(
            "INSERT INTO catalog_groups(id,account,peer) VALUES(?,1,?)",
            [i, -i],
        )
        .unwrap();
        f.c.execute(
            "INSERT INTO catalog_items VALUES(?,?,?,0,1,'video','','','version','normal')",
            [i, i, i],
        )
        .unwrap();
        f.c.execute(
            "INSERT INTO catalog_versions(resource,version) VALUES(?,'version')",
            [i],
        )
        .unwrap();
        f.c.execute(
            "INSERT INTO catalog_sources VALUES(?,'version',?,'')",
            params![i, format!("document:{i}")],
        )
        .unwrap();
    }
    f.c.execute_batch("UPDATE video_sources SET version='version',width=1280,height=720 WHERE local_id<=2;
        UPDATE video_sources SET width=1920,height=1080 WHERE local_id=2;
        UPDATE video_sources SET dhash=CASE local_id WHEN 1 THEN 0 WHEN 3 THEN 31 WHEN 4 THEN 1023 END,weak=0;").unwrap();
    let (_, answer) = f.scan(json!({"kind":"all"}));
    let groups = answer["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 4, "{groups:?}");
    assert!(
        groups
            .iter()
            .any(|g| g["kind"] == "otherQuality" && g["recommended"] == 2)
    );
    assert!(
        groups
            .iter()
            .any(|g| g["kind"] == "exact" && g["members"] == json!([1, 5]))
    );
    for pair in [[1, 3], [3, 4]] {
        assert!(
            groups
                .iter()
                .any(|g| g["kind"] == "similar" && g["members"] == json!(pair))
        );
    }
    let (_, one) = f.scan(json!({"kind":"single","row":answer["entries"]["1"]["row"]}));
    assert_eq!(one["groups"].as_array().unwrap().len(), 3);
}

#[test]
fn registered_copy_is_independent_and_keep_is_mandatory() {
    let mut f = Fixture::new();
    f.add(-1, 1, "original.mp4", b"abc");
    let dest = Path::new(&f.s.root).join("copy.mp4");
    fs::write(&dest, b"abc").unwrap();
    let path = dest.canonicalize().unwrap().to_str().unwrap().to_owned();
    f.c.execute("INSERT INTO sharing_entities(account,path,bytes,digest) SELECT account,?,bytes,digest FROM receipts",[&path]).unwrap();
    f.c.execute("INSERT INTO media_copies(account,root,task_id,peer,message,media,source_path,source_generation,attempt,receipt_copy,path,relative,bytes,digest)
        SELECT account,task_root,local_id,peer,message,media,path,1,attempt,receipt_copy,?,'copy.mp4',bytes,digest FROM catalog_completed",[&path]).unwrap();
    let (batch, answer) = f.scan(json!({"kind":"all"}));
    let id = answer["groups"][0]["members"][1].as_i64().unwrap();
    assert!(id > 1);
    assert!(answer["entries"][id.to_string()]["row"]["copy"] == true);
    assert!(plan::preview(&f.c, &batch, &json!([{"group":0,"remove":[id]}]), "files").is_err());
    assert!(
        plan::preview(
            &f.c,
            &batch,
            &json!([{"group":0,"keep":id,"remove":[id]}]),
            "files"
        )
        .is_err()
    );
    let plan = plan::preview(
        &f.c,
        &batch,
        &json!([{"group":0,"keep":1,"remove":[id]}]),
        "files",
    )
    .unwrap();
    assert_eq!(
        plan.execute(&mut f.c, files::remove).unwrap()["releasedBytes"],
        3
    );
    assert!(!dest.exists());
    f.check("original.mp4");
    assert_eq!(f.count(), 1);
}

#[test]
fn changed_session_and_hard_links_reject_old_plan() {
    let mut f = Fixture::new();
    f.shared();
    let p = f.plan(json!([1, 2]), "files");
    f.c.execute("UPDATE login_generation SET generation=generation+1", [])
        .unwrap();
    assert_eq!(p.execute(&mut f.c, files::remove), Err(STALE));
    f.s = Scope::current(&f.c, 1, &f.s.root).unwrap();
    let p = f.plan(json!([1, 2]), "files");
    let root = Path::new(&f.s.root);
    fs::hard_link(root.join("a/one.mp4"), root.join("alias.mp4")).unwrap();
    assert_eq!(p.execute(&mut f.c, files::remove), Err(STALE));
    assert_eq!(f.count(), 3);
    f.check("a/one.mp4");
    f.check("alias.mp4");
}

#[cfg(windows)]
#[test]
fn real_open_file_veto_rolls_back_both_records() {
    let mut f = Fixture::new();
    f.shared();
    let p = f.plan(json!([1, 2]), "files");
    let _held = fs::File::open(Path::new(&f.s.root).join("a/one.mp4")).unwrap();
    let result = p.execute(&mut f.c, files::remove).unwrap();
    assert_eq!(result["releasedBytes"], 0);
    assert_eq!(result["items"][0]["status"], "failed");
    assert_eq!(result["items"][1]["status"], "failed");
    assert_eq!(f.count(), 3);
    f.check("a/one.mp4");
}

#[test]
fn reports_unindexed_missing_changed_and_unsafe_separately() {
    let mut f = Fixture::new();
    for i in 1..=4 {
        f.add(-1, i, &format!("v{i}.mp4"), b"abc");
    }
    let root = Path::new(&f.s.root);
    f.c.execute(
        "DELETE FROM video_features WHERE path=(SELECT path FROM receipts WHERE message=1)",
        [],
    )
    .unwrap();
    fs::remove_file(root.join("v2.mp4")).unwrap();
    fs::write(root.join("v3.mp4"), b"xyz").unwrap();
    fs::hard_link(root.join("v4.mp4"), root.join("extra.mp4")).unwrap();
    let (_, answer) = f.scan(json!({"kind":"all"}));
    for key in ["pending", "missing", "changed", "denied"] {
        assert_eq!(answer[key], 1, "{answer}");
    }
    assert_eq!(answer["indexed"], 0);
}

#[test]
fn grouped_scan_resumes_after_first_matching_file() {
    use crate::storage::sync_center::{
        Action,
        activity::{PAUSE_AT, test_control},
    };
    let mut f = Fixture::new();
    f.shared();
    let root = f.s.root.clone();
    std::thread::scope(|threads| {
        let scan = threads.spawn(|| {
            PAUSE_AT.set(Some(1));
            f.scan(json!({"kind":"group","peer":"-1"})).1
        });
        let snap = test_control(&root, "dedup", Action::Pause);
        let resumed = test_control(&root, "dedup", Action::Resume);
        assert_eq!(scan.join().unwrap()["indexed"], 2);
        assert_eq!(snap["done"], 1);
        assert_eq!(snap["group"], "-1");
        assert_eq!(resumed["done"], 1);
    });
}
