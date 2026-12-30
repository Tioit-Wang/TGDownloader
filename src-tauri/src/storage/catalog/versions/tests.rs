use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
const KEY: Key = Key {
    message: 1,
    item: 0,
};
fn fixture() -> (tempfile::TempDir, Store, Ticket) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let t = db.catalog_ticket(1, -10).unwrap();
    (dir, db, t)
}
fn observe(db: &Store, t: Ticket, sources: &[&str], edit: i64) -> Result<Ticket> {
    let r = Resource {
        key: KEY,
        published: 1,
        kind: Kind::Video,
        title: format!("caption {edit}"),
        origin: "-10".into(),
        version: sources[0].into(),
        sources: sources
            .iter()
            .map(|s| Source {
                source: s.to_string(),
                quality: if *s == "hi" { "720p" } else { "360p" }.into(),
            })
            .collect(),
    };
    let row = json!({"peer":"-10","message_id":1,"media_id":r.version,"name":"same.mp4","title":r.title,"edit_date":edit,"kind":"video","variants":sources.iter().map(|s|json!({"media_id":s})).collect::<Vec<_>>()});
    db.catalog_commit_preview(
        t,
        Page {
            account: 1,
            peer: -10,
            cursor: None,
            scanned: Span { lo: 1, hi: 1 },
            resources: vec![r],
        },
        vec![row],
    )
}
fn card(db: &Store, t: Ticket) -> Value {
    let p = db.feed_page(t, None, 120).unwrap();
    assert_eq!(p["count"], 1);
    p["rows"][0].clone()
}
#[test]
fn edited_quality_primary_and_stale() {
    let (_dir, db, t) = fixture();
    let t = observe(&db, t, &["lo"], 1).unwrap();
    let t = observe(&db, t, &["lo"], 2).unwrap();
    assert_eq!(card(&db, t)["title"], "caption 2");
    let t = observe(&db, t, &["lo", "hi"], 2).unwrap();
    let t = observe(&db, t, &["hi", "lo"], 3).unwrap();
    let row = card(&db, t);
    assert_eq!(row["catalog"]["versions"], 1);
    assert_eq!(row["media_id"], "hi");
    assert_eq!(row["catalog"]["version"], "lo");
    assert_eq!(db.catalog_variants(t, KEY).unwrap().len(), 2);
    assert!(db.replacement_events(t, 0).unwrap().is_empty());
    let t2 = observe(&db, t, &["new"], 4).unwrap();
    assert!(observe(&db, t, &["lo"], 2).is_err());
    let t = observe(&db, t2, &["unknown"], 2).unwrap();
    let t = observe(&db, t, &["hi"], 5).unwrap();
    let t = observe(&db, t, &["new", "lo"], 5).unwrap();
    let row = card(&db, t);
    assert_eq!(row["catalog"]["remote"], "unknown");
    assert_eq!(row["media_id"], "new");
    assert_eq!(row["catalog"]["versions"], 2);
    assert_eq!(
        row["catalog"]["history"][1]["qualities"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(db.replacement_events(t, 0).unwrap().len(), 1);
    println!(
        "FIXTURE A1 A4 1 card; lo=[lo,hi] primary hi; new=[new]; stale ticket/time/old ignored; ambiguous unknown"
    );
}
#[test]
fn plan_f_download_swap_then_add_720p() {
    use std::io::{Read, Seek};
    use std::process::Command;
    let (dir, db, t) = fixture();
    let t = observe(&db, t, &["lo"], 1).unwrap();
    let root = dir.path().to_str().unwrap().to_owned();
    let path = dir.path().join("lo.webm");
    let scripts = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts");
    let decode = std::env::var("T6F_DECODE").as_deref() == Ok("1");
    if decode {
        assert!(
            Command::new("node")
                .arg(scripts.join("check-t1d-a2-local-playback.mjs"))
                .arg("encode")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
    } else {
        fs::write(&path, b"synthetic receipt").unwrap();
    }
    let original = fs::read(&path).unwrap();
    let hash = Sha256::digest(&original)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let task =
        json!({"peer":"-10","message_id":1,"media_id":"lo","size":original.len(),"path":"lo.webm"});
    assert_eq!(
        db.enqueue_legacy_fixture(1, root.clone(), vec![task])
            .unwrap(),
        1
    );
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    let receipt = json!({"file":path.canonicalize().unwrap(),"sha256":hash,"bytes":original.len(),"reused":0,"ms":1});
    assert!(db.complete_job(job, receipt).unwrap());
    let old = FileKey {
        key: KEY,
        version: "lo".into(),
        source: "lo".into(),
    };
    let id = db.catalog_local_id(t, old.clone()).unwrap().unwrap();
    let before = card(&db, t);
    assert_eq!(before["catalog"]["versions"], 1);
    assert_eq!(before["catalog"]["local"], "available");
    assert!(db.replacement_events(t, 0).unwrap().is_empty());
    let t = observe(&db, t, &["new"], 2).unwrap();
    let swapped = card(&db, t);
    let events = db.replacement_events(t, 0).unwrap();
    assert_eq!(events.len(), 1);
    let t = observe(&db, t, &["new", "hi"], 3).unwrap();
    drop(db);
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    let added = card(&db, t);
    assert_eq!(db.replacement_events(t, 0).unwrap().len(), 1);
    for (row, count) in [(&swapped, 1), (&added, 2)] {
        let m = &row["catalog"];
        assert_eq!(row["media_id"], "new");
        assert_eq!(m["versions"], 2);
        assert_eq!(m["version"], "new");
        assert_eq!(m["local"], "none");
        assert_eq!(m["sources"], json!([]));
        let history = m["history"].as_array().unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["version"], "new");
        let qualities = history[0]["qualities"].as_array().unwrap();
        assert_eq!(qualities.len(), count);
        assert!(
            qualities
                .iter()
                .any(|q| q["source"] == "new" && q["quality"] == "360p")
        );
        assert!(
            qualities
                .iter()
                .all(|q| q["local"] == "none" && q["localId"].is_null())
        );
        assert_eq!(history[1]["version"], "lo");
        let previous = history[1]["qualities"].as_array().unwrap();
        assert_eq!(previous.len(), 1);
        assert_eq!(previous[0]["source"], "lo");
        assert_eq!(previous[0]["local"], "available");
        assert_eq!(previous[0]["localId"], id);
    }
    assert!(
        added["catalog"]["history"][0]["qualities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|q| q["source"] == "hi" && q["quality"] == "720p")
    );
    for source in ["new", "hi"] {
        let key = FileKey {
            key: KEY,
            version: "new".into(),
            source: source.into(),
        };
        assert!(db.catalog_playback(t, key).unwrap().is_none());
    }
    let mut lease = db.catalog_playback(t, old).unwrap().unwrap();
    assert!(lease.validate(&db, 1, &root).is_some());
    lease.file.rewind().unwrap();
    let mut bytes = Vec::new();
    lease.file.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, original);
    println!(
        "PLAN F -10/1 cards=1/1/1 versions=1/2/2 replacements=0/1/1 old=lo available id={id} sha256={hash} latest=new:360p+hi:720p both none decode={decode}"
    );
    if decode {
        let input = dir.path().join("plan-f.json");
        fs::write(
            &input,
            json!({"swapped":swapped,"added":added,"id":id,"bytes":bytes}).to_string(),
        )
        .unwrap();
        assert!(
            Command::new("node")
                .arg(scripts.join("check-versions.mjs"))
                .arg("--plan-f")
                .arg(input)
                .status()
                .unwrap()
                .success()
        );
    }
}

#[test]
fn old_receipt_after_swap_keeps_verified_lease_and_favorite() {
    let (dir, db, t) = fixture();
    let t = observe(&db, t, &["lo", "hi"], 1).unwrap();
    let root = dir.path().to_str().unwrap().to_string();
    let digest = |bytes: &[u8]| {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    let hash = digest(b"abc");
    let mut pending = None;
    for source in ["lo", "hi"] {
        let relative = format!("{source}.mp4");
        let path = dir.path().join(&relative);
        fs::write(&path, b"abc").unwrap();
        let row = json!({"peer":"-10","message_id":1,"media_id":source,"size":3,"path":relative});
        assert_eq!(
            db.enqueue_legacy_fixture(1, root.clone(), vec![row])
                .unwrap(),
            1
        );
        let job = db.claim_next(1, root.clone()).unwrap().unwrap();
        let receipt =
            json!({"file":path.canonicalize().unwrap(),"sha256":hash,"bytes":3,"reused":0,"ms":1});
        if source == "lo" {
            assert!(db.complete_job(job, receipt).unwrap());
            db.call(|c| {
                assert_eq!(
                    c.execute("UPDATE tasks SET favorite=1 WHERE media='lo'", [])?,
                    1
                );
                Ok(())
            })
            .unwrap();
        } else {
            pending = Some((job, receipt));
        }
    }
    let (job, receipt) = pending.unwrap();
    let t = std::thread::scope(|threads| {
        let (release, wait) = std::sync::mpsc::sync_channel(0);
        let store = &db;
        let late = threads.spawn(move || {
            wait.recv().unwrap();
            store.complete_job(job, receipt).unwrap()
        });
        let t = observe(&db, t, &["new"], 2).unwrap();
        release.send(()).unwrap();
        assert!(late.join().unwrap());
        t
    });
    drop(db);
    let db = Store::open(&dir.path().join("test.db")).unwrap();
    let row = card(&db, t);
    let m = &row["catalog"];
    assert_eq!(m["local"], "none");
    assert_eq!(m["previous"].as_array().unwrap().len(), 2);
    assert_eq!(m["sources"], json!([]));
    for q in m["history"][1]["qualities"].as_array().unwrap() {
        let mut k = FileKey {
            key: KEY,
            version: "lo".into(),
            source: q["source"].as_str().unwrap().into(),
        };
        assert_eq!(q["local"], "available");
        assert_eq!(
            db.catalog_local_id(t, k.clone()).unwrap(),
            q["localId"].as_i64()
        );
        assert!(db.catalog_playback(t, k.clone()).unwrap().is_some());
        k.version = "new".into();
        assert!(db.catalog_playback(t, k).unwrap().is_none());
    }
    db.call(|c| {
        assert!(
            c.prepare("SELECT 1 FROM tasks WHERE media='lo' AND favorite=1")?
                .exists([])?
        );
        Ok(())
    })
    .unwrap();
    let old_id = m["history"][1]["qualities"][0]["localId"].as_i64().unwrap();
    let source = m["history"][1]["qualities"][0]["source"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(db.library_latest(t, old_id, 1, source.clone()).is_err());
    db.call(|c| {
        c.execute(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-10,'{}',1)",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let jump = db.library_latest(t, old_id, 1, source.clone()).unwrap();
    assert_eq!(jump["catalog"]["version"], "new");
    assert_eq!(jump["catalog"]["local"], "none");
    assert_eq!(jump["catalog"]["history"], m["history"]);
    assert!(db.library_latest(t, old_id, 2, source.clone()).is_err());
    assert!(db.library_latest(t, old_id, 1, "new".into()).is_err());
    db.call(|c| {
        c.execute("UPDATE tracked_groups SET removed_at=1", [])?;
        Ok(())
    })
    .unwrap();
    let offline = db.library_latest(t, old_id, 1, source.clone()).unwrap();
    assert_eq!(offline["removed"], true);
    assert_eq!(offline["catalog"]["remote"], "denied");
    let other = tempfile::tempdir().unwrap();
    db.catalog_select_root(1, other.path()).unwrap();
    assert!(db.library_latest(t, old_id, 1, source).is_err());
    println!(
        "FIXTURE library old receipt -> new, old qualities retained; no tracking/wrong message/source/epoch refused; removed local only"
    );
    let after = digest(&fs::read(dir.path().join("lo.mp4")).unwrap());
    assert_eq!(hash, after);
    println!(
        "FIXTURE A2 lo+late hi -> old only; favorite retained; 2 leases; before={hash} after={after}"
    );
}
#[test]
fn gated_replacements() {
    for (enabled, permission, count) in [
        (false, "allowed", 0),
        (true, "lost", 0),
        (true, "allowed", 1),
    ] {
        let (_dir, db, t) = fixture();
        let generation=db.call(move|c|{c.execute("INSERT INTO tracked_groups(account,peer,dialog,sort_key,permission) VALUES(1,-10,'{}',1,?)",[permission])?;c.execute("INSERT INTO tracking_grants(account,peer,enabled) VALUES(1,-10,1)",[])?;Ok(c.query_row("SELECT generation FROM login_generation",[],|r|r.get(0))?)}).unwrap();
        assert!(!db.replacement_download(t).unwrap());
        if enabled {
            db.set_replacement_download(t, true).unwrap();
        }
        let t = observe(&db, t, &["lo"], 1).unwrap();
        let t = observe(&db, t, &["new", "hi"], 2).unwrap();
        let t = observe(&db, t, &["new", "hi"], 2).unwrap();
        let events = db.replacement_events(t, 0).unwrap();
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        let check = ReplacementCheck {
            generation,
            tracking_revision: 1,
            grant_revision: 1,
            rule_source: Some("hi".into()),
            dedup_cleared: true,
        };
        let candidate = |c| db.replacement_candidate(t, event.clone(), c).unwrap();
        assert_eq!(
            candidate(check.clone()).map(|k| k.source),
            if count == 1 { Some("hi".into()) } else { None }
        );
        assert!(
            candidate(ReplacementCheck {
                rule_source: None,
                ..check.clone()
            })
            .is_none()
        );
        assert!(
            candidate(ReplacementCheck {
                dedup_cleared: false,
                ..check.clone()
            })
            .is_none()
        );
        assert!(
            candidate(ReplacementCheck {
                grant_revision: 2,
                ..check.clone()
            })
            .is_none()
        );
        db.set_replacement_download(t, false).unwrap();
        db.set_replacement_download(t, true).unwrap();
        assert!(candidate(check).is_none());
        assert_eq!(db.catalog_progress(t).unwrap().rows, 1);
        assert_eq!(db.task_count(1).unwrap(), 0);
        println!(
            "FIXTURE A3 enabled={enabled} permission={permission} events=1 candidates={count} rows=1 tasks=0"
        );
    }
}

#[test]
fn review_uses_same_resolver_and_event_rolls_back_with_page() {
    let (_dir, db, t) = fixture();
    let t = observe(&db, t, &["lo"], 1).unwrap();
    let generation=db.call(|c|{
        c.execute("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-10,'{}',1)",[])?;
        c.execute_batch("CREATE TEMP TRIGGER fail_event AFTER INSERT ON catalog_replacements BEGIN SELECT RAISE(ABORT,'fixture'); END;")?;
        Ok(c.query_row("SELECT generation FROM login_generation",[],|r|r.get(0))?)
    }).unwrap();
    assert!(observe(&db, t, &["new"], 2).is_err());
    assert_eq!(card(&db, t)["media_id"], "lo");
    assert!(db.replacement_events(t, 0).unwrap().is_empty());
    db.call(|c| {
        c.execute_batch("DROP TRIGGER fail_event")?;
        Ok(())
    })
    .unwrap();
    let review = |ticket, main: &str, ids: &[&str]| {
        let r = Resource {
            key: KEY,
            published: 1,
            kind: Kind::Video,
            title: "same".into(),
            origin: "-10".into(),
            version: main.into(),
            sources: ids
                .iter()
                .map(|s| Source {
                    source: s.to_string(),
                    quality: "720p".into(),
                })
                .collect(),
        };
        let row = json!({"peer":"-10","message_id":1,"media_id":main,"edit_date":2});
        db.apply_review(
            ticket,
            generation,
            1,
            vec![(KEY, Observation::Media(r, row))],
        )
        .unwrap()
    };
    let t = review(t, "hi", &["hi", "lo"]);
    assert_eq!(card(&db, t)["catalog"]["version"], "lo");
    let t = review(t, "new", &["new"]);
    let t = review(t, "new", &["new", "hd"]);
    assert_eq!(card(&db, t)["catalog"]["versions"], 2);
    assert_eq!(db.replacement_events(t, 0).unwrap().len(), 1);
    assert_eq!(
        card(&db, t)["catalog"]["history"][0]["qualities"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    println!(
        "FIXTURE PLAN-F rollback preserved lo; review promoted hi, replaced new, added hd; versions=2 events=1 cards=1"
    );
}
