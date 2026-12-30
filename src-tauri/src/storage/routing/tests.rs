use super::*;
use crate::media::video::LocalPlayback;
use rusqlite::TransactionBehavior;
use std::{
    fs,
    sync::{Arc, Barrier},
};

struct Fixture {
    db: Store,
    root: String,
    dir: tempfile::TempDir,
}
const DATA: &[u8] = b"synthetic";
fn sql(db: &Store, sql: &'static str) {
    db.call(move |c| {
        c.execute_batch(sql)?;
        Ok(())
    })
    .unwrap()
}
fn row(n: i64) -> Value {
    json!({"peer":"-7","message_id":n,"media_id":format!("document:{n}"),"size":DATA.len(),"path":format!("{n}.mp4"),"kind":"video","width":1280,"height":720,"duration":30})
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("media");
        fs::create_dir(&base).unwrap();
        let root = base.to_str().unwrap().to_string();
        let db = Store::open(&dir.path().join("test.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &base).unwrap();
        db.catalog_ticket(1, -7).unwrap();
        let raw = root.clone();
        db.call(move |c| {
            c.execute("INSERT INTO workspace_roots VALUES(1,?)", [raw])?;
            Ok(())
        })
        .unwrap();
        sql(&db,"INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1);
            INSERT INTO tracking_grants VALUES(1,-7,1,1);
            INSERT INTO tracking_grant_scope SELECT 1,-7,root,1,1,'inherit',0 FROM catalog_roots;
            INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,1);
            INSERT INTO catalog_items SELECT 1,id,1,0,1,'video','','','document:2','normal' FROM catalog_groups;
            INSERT INTO catalog_versions(resource,version) VALUES(1,'document:2');
            INSERT INTO catalog_sources VALUES(1,'document:2','document:1','720p');
            INSERT INTO catalog_display VALUES(1,'document:2','{\"media_id\":\"document:1\",\"size\":9,\"width\":1280,\"height\":720,\"duration\":30}');");
        let path = base.join("1.mp4");
        fs::write(&path, DATA).unwrap();
        db.enqueue_legacy_fixture(1, root.clone(), vec![row(1)])
            .unwrap();
        let job = db.claim_next(1, root.clone()).unwrap().unwrap();
        assert!(db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"bytes":DATA.len(),"sha256":hex(&Sha256::digest(DATA)),"reused":0,"ms":1})).unwrap());
        db.index_completed(1, &root, 1).unwrap();
        let img = image::GrayImage::from_fn(9, 8, |x, y| {
            image::Luma([if (x + y) % 2 == 0 { 240 } else { 10 }])
        });
        let cover = crate::storage::dedup::Cover::from_cache(&img, false).unwrap();
        assert!(!cover.weak);
        let file = "a".repeat(32) + ".bin";
        let cache = dir.path().canonicalize().unwrap();
        img.save_with_format(cache.join(&file), image::ImageFormat::Png)
            .unwrap();
        let bytes = fs::read(cache.join(&file)).unwrap();
        db.call(move |c| {
            c.execute(
                "INSERT INTO preview_root(account,path) VALUES(1,?)",
                [cache.to_str()],
            )?;
            c.execute(
                "INSERT INTO preview_blob VALUES(1,?,?,?)",
                params![hex(&Sha256::digest(&bytes)), file, bytes.len() as i64],
            )?;
            c.execute(
                "UPDATE video_sources SET dhash=?,weak=0",
                [cover.dhash as i64],
            )?;
            Ok(())
        })
        .unwrap();
        Self { db, root, dir }
    }
    fn reopen(self) -> Self {
        let Self { db, root, dir } = self;
        drop(db);
        let db = Store::open(&dir.path().join("test.db")).unwrap();
        Self { db, root, dir }
    }
    fn add(&self, n: i64, source: i64, height: i64, preview: bool) {
        let mut meta = row(n);
        meta["height"] = json!(height);
        meta["media_id"] = json!(format!("document:{source}"));
        self.db.call(move|db|{
            db.execute("INSERT INTO discovery_candidates(account,peer,grant_revision,message,item,version,source,published,rule_revision,root,directory,event,metadata) SELECT 1,-7,1,?,0,?,?,2,(SELECT max(revision) FROM discovery_rules),root,'',NULL,? FROM catalog_roots",params![n,meta["media_id"].as_str(),meta["media_id"].as_str(),meta.to_string()])?;
            if preview {let c=Candidate::get(db,db.last_insert_rowid())?;
                db.execute("INSERT INTO preview_ref SELECT 1,'-7',?,'cover','jpeg',digest,0 FROM preview_blob",[evidence::cover_key(&c)])?;}
            Ok(())
        }).unwrap();
    }
    fn route(&self, n: i64) -> Result<Decision> {
        self.db.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let id = tx.query_row(
                "SELECT rowid FROM discovery_candidates WHERE message=?",
                [n],
                |r| r.get(0),
            )?;
            let d = route(&tx, id)?;
            tx.commit()?;
            Ok(d)
        })
    }
    fn policy(&self, peer: Option<i64>, value: Option<&str>) -> Value {
        self.db
            .set_sharing_policy(1, peer, value.map(String::from))
            .unwrap()
    }
    fn state(&self, n: i64) -> String {
        self.db.call(move|db|Ok(db.query_row("SELECT policy||':'||policy_source||':'||action||':'||relation||':'||marked FROM subscription_routes WHERE message=?",[n],|r|r.get(0))?)).unwrap()
    }
    fn list(&self) -> Value {
        review::run(
            &self.db,
            1,
            self.root.clone(),
            None,
            &LocalPlayback::default(),
        )
        .unwrap()["items"]
            .clone()
    }
    fn pending(&self) -> Value {
        self.policy(None, Some("review"));
        self.add(3, 3, 720, true);
        assert_eq!(self.route(3).unwrap(), Decision::Review);
        self.list()[0].clone()
    }
    fn act(&self, row: &Value, action: &str) -> std::result::Result<Value, &'static str> {
        act(&self.db, self.root.clone(), row, action)
    }
}
fn act(
    db: &Store,
    root: String,
    row: &Value,
    action: &str,
) -> std::result::Result<Value, &'static str> {
    let req=serde_json::from_value(json!({"candidateId":row["candidateId"],"taskId":row["taskId"],"revision":row["revision"],"action":action})).unwrap();
    review::run(db, 1, root, Some(req), &LocalPlayback::default())
}
#[test]
fn similarity_compare_restart_and_two_claims() {
    let f = Fixture::new();
    f.add(4, 4, 720, true);
    assert_eq!(f.route(4).unwrap(), Decision::Download { marked: true });
    assert_eq!(f.state(4), "mark:global:download:similar:1");
    f.policy(None, Some("review"));
    let f = f.reopen();
    let item = f.pending();
    assert_eq!(item["reasons"].as_array().unwrap().len(), 3);
    f.add(5, 5, 720, false);
    assert_eq!(f.route(5).unwrap(), Decision::Download { marked: false });
    f.db.enqueue_legacy_fixture(1, f.root.clone(), vec![row(5), row(6)])
        .unwrap();
    let compare = f.act(&item, "compare").unwrap();
    assert!(compare["local"].as_i64().unwrap() >= 1 << 51);
    assert_eq!(compare["remote"]["message_id"], 3);
    let f = f.reopen();
    assert_eq!(f.list(), json!([item]));
    let mut messages = vec![];
    for _ in 0..2 {
        messages.push(
            f.db.claim_next(1, f.root.clone()).unwrap().unwrap().row["message_id"]
                .as_i64()
                .unwrap(),
        );
    }
    assert_eq!(messages, [5, 6]);
    assert!(f.db.claim_next(1, f.root.clone()).unwrap().is_none());
    println!(
        "T5c-A1 T5f-A1 default=mark:similar; restart=review; compare=lease; restart=pending:1; claims=5,6,none"
    );
}
#[test]
fn override_failure_reopen_and_inherit() {
    let f = Fixture::new();
    assert_eq!(f.policy(Some(-7), Some("mark"))["source"], "group");
    f.policy(None, Some("review"));
    sql(
        &f.db,
        "CREATE TEMP TRIGGER reject BEFORE UPDATE ON sharing_policy BEGIN SELECT RAISE(ABORT,'fixture'); END",
    );
    assert!(
        f.db.set_sharing_policy(1, None, Some("mark".into()))
            .is_err()
    );
    let f = f.reopen();
    assert_eq!(
        f.db.sharing_policy(1, Some(-7)).unwrap(),
        json!({"global":"review","override":"mark","source":"group","effective":"mark"})
    );
    f.add(3, 3, 720, true);
    f.route(3).unwrap();
    assert_eq!(f.state(3), "mark:group:download:similar:1");
    assert_eq!(f.policy(Some(-7), None)["effective"], "review");
    let f = f.reopen();
    f.add(4, 4, 720, true);
    assert_eq!(f.route(4).unwrap(), Decision::Review);
    assert_eq!(f.state(3), "mark:group:download:similar:1");
    println!(
        "T5c-A2 global mark->review; failed save rollback; reopen group=mark; inherit+reopen=review; old snapshot unchanged"
    );
}
#[test]
fn matrix_reuse_recheck_quality_and_cover() {
    for policy in ["mark", "review"] {
        let f = Fixture::new();
        f.policy(None, Some(policy));
        f.add(3, 3, 480, true);
        assert_eq!(f.route(3).unwrap(), Decision::Download { marked: true });
        assert!(f.state(3).ends_with("download:cover_only:1"));
        f.add(4, 1, 720, false);
        assert_eq!(f.route(4).unwrap(), Decision::Reuse { task_id: 1 });
        assert!(f.state(4).ends_with("reuse:exact:0"));
        f.add(5, 2, 480, false);
        assert_eq!(f.route(5).unwrap(), Decision::Download { marked: false });
        assert!(f.state(5).ends_with("download:other_quality:0"));
        // Pre-fix routes may still promise a different source's receipt.
        sql(
            &f.db,
            "UPDATE subscription_routes SET action='reuse' WHERE message=5",
        );
        assert_eq!(f.route(5).unwrap(), Decision::Download { marked: false });
        sql(
            &f.db,
            "INSERT INTO discovery_rules VALUES(1,-7,2,2,'{\"quality\":\"480p\"}',NULL)",
        );
        f.add(6, 2, 480, false);
        assert_eq!(f.route(6).unwrap(), Decision::Download { marked: false });
        assert!(f.state(6).ends_with("download:other_quality:0"));
        fs::remove_file(Path::new(&f.root).join("1.mp4")).unwrap();
        assert_eq!(f.route(4).unwrap(), Decision::Download { marked: false });
        f.add(7, 1, 720, false);
        assert_eq!(f.route(7).unwrap(), Decision::Download { marked: false });
        println!(
            "T5c-A3 {policy}: cover_only=marked exact=reuse higher=other_quality explicit=download missing(reentry,new)=download"
        );
    }
}
#[test]
fn manual_is_not_a_receipt_and_replaced_file_refused() {
    let f = Fixture::new();
    let item = f.pending();
    let path = Path::new(&f.root).join("1.mp4");
    fs::write(&path, b"different").unwrap();
    let rejected = f.act(&item, "manual").unwrap();
    assert_eq!(rejected["state"], "review");
    assert!(rejected["conflict"].is_string());
    fs::write(&path, DATA).unwrap();
    assert_eq!(f.act(&item, "manual").unwrap()["state"], "manual");
    assert_eq!(f.route(3).unwrap(), Decision::Review);
    assert_eq!(f.state(3), "review:global:manual:similar:1");
    assert_eq!(f.list(), json!([]));
    f.db.call(|c|{assert!(c.prepare("SELECT 1 FROM subscription_routes WHERE task_id=1 AND instr(evidence,(SELECT digest FROM receipts))=0 AND (SELECT count(*) FROM receipts)=1 AND (SELECT count(*) FROM tasks)=1")?.exists([])?);Ok(())}).unwrap();
    println!(
        "T5f-A3 same-size replacement rejected; restored=manual:similar task_id=1; receipts 1->1; tasks 1->1; copied digest=0"
    );
}
#[test]
fn two_windows_choose_once() {
    let f = Fixture::new();
    let item = f.pending();
    let other = Store::open(&f.dir.path().join("test.db")).unwrap();
    let gate = Arc::new(Barrier::new(2));
    let (a, b) = std::thread::scope(|s| {
        let a = s.spawn(|| {
            gate.wait();
            f.act(&item, "download").unwrap()
        });
        gate.wait();
        let b = act(&other, f.root.clone(), &item, "ignored").unwrap();
        (a.join().unwrap(), b)
    });
    assert_eq!(a["state"], b["state"]);
    assert_ne!(a["conflict"].is_string(), b["conflict"].is_string());
    assert_eq!(f.list(), json!([]));
    let expected = if a["state"] == "download" {
        Decision::Download { marked: true }
    } else {
        Decision::Review
    };
    assert_eq!(f.route(3).unwrap(), expected);
    f.add(4, 4, 720, true);
    assert_eq!(f.route(4).unwrap(), Decision::Review);
    assert_eq!(
        f.act(&f.list()[0], "download").unwrap()["state"],
        "download"
    );
    assert_eq!(f.route(4).unwrap(), Decision::Download { marked: true });
    println!(
        "T5f-A2 two connections winner={} conflicts=1; next similar still review; continue=download:marked",
        a["state"]
    );
}
#[test]
fn stale_and_unauthorized_are_rejected() {
    let f = Fixture::new();
    let item = f.pending();
    let mut bad = item.clone();
    bad["taskId"] = json!(17);
    assert!(f.act(&bad, "ignored").is_err());
    assert!(
        review::run(
            &f.db,
            1,
            f.root.clone() + "x",
            None,
            &LocalPlayback::default()
        )
        .is_err()
    );
    f.db.quota(1, Some([1, 1, 0, 0])).unwrap();
    assert!(f.act(&item, "download").is_err());
    sql(&f.db, "UPDATE login_generation SET generation=generation+1");
    assert!(f.act(&item, "ignored").is_err());
    let current = f.list()[0].clone();
    sql(&f.db, "UPDATE tracked_groups SET permission='lost'");
    assert!(f.route(3).is_err());
    assert_eq!(f.list(), json!([]));
    for a in ["compare", "download", "manual", "ignored"] {
        assert!(f.act(&current, a).is_err());
    }
    sql(
        &f.db,
        "UPDATE tracked_groups SET permission='allowed'; UPDATE tracking_grants SET enabled=0",
    );
    assert!(f.route(3).is_err());
    assert!(f.act(&current, "manual").is_err());
    println!(
        "T5f fences: wrong task/root, quota, login, lost permission and grant revocation rejected"
    );
}
