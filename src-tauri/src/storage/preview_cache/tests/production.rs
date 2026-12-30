use super::*;
use crate::storage::catalog;
use serde_json::json;

#[test]
fn a5_completed_video_indexes_and_live_receipt_are_not_cache_files() {
    let (tmp, c) = sandbox();
    let db = &c.db;
    db.catalog_select_root(1, &c.download).unwrap();
    let ticket = db.catalog_ticket(1, -1).unwrap();
    let key1 = catalog::Key {
        message: 1,
        item: 0,
    };
    let ticket = db
        .catalog_commit(
            ticket,
            catalog::Page {
                account: 1,
                peer: -1,
                cursor: None,
                scanned: catalog::Span { lo: 1, hi: 1 },
                resources: vec![catalog::Resource {
                    key: key1.clone(),
                    published: 42,
                    kind: catalog::Kind::Video,
                    title: "sample".into(),
                    origin: "test".into(),
                    version: "v1".into(),
                    sources: vec![catalog::Source {
                        source: "document:7".into(),
                        quality: "720p".into(),
                    }],
                }],
            },
        )
        .unwrap();
    let root = c.download.to_str().unwrap().to_owned();
    let path = c.download.join("sample.mp4");
    let data = vec![7u8; 65536];
    fs::write(&path, &data).unwrap();
    db.enqueue_legacy_fixture(1,root.clone(),vec![json!({"peer":"-1","message_id":1,"media_id":"document:7","size":data.len(),"path":"sample.mp4"})]).unwrap();
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    let id = job.id;
    assert!(db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"bytes":data.len(),"sha256":hex(&Sha256::digest(&data)),"reused":0,"ms":1})).unwrap());
    db.index_completed(1, &root, id).unwrap();
    let mut lease = db
        .catalog_playback(
            ticket,
            catalog::FileKey {
                key: key1,
                version: "v1".into(),
                source: "document:7".into(),
            },
        )
        .unwrap()
        .unwrap();
    let usage = c.usage().unwrap();
    assert_eq!((usage.total, usage.managed, usage.playback), (0, 0, 0));
    let row = usage
        .rows
        .iter()
        .find(|r| r.category == "dedup" && r.peer == "-1")
        .unwrap();
    assert_eq!(row.count, 2);
    assert!(row.bytes > 64 && row.bytes < data.len() as u64);
    assert_eq!(
        usage.index_payload,
        usage.rows.iter().map(|r| r.bytes).sum::<u64>()
    );
    c.put(key(1), 0, b"cover").unwrap();
    c.migrate(tmp.path()).unwrap();
    let plan = c.cleanup(scope(), None).unwrap();
    assert_eq!(plan.bytes, 5);
    c.cleanup(scope(), Some(plan.token)).unwrap();
    assert_eq!(lease.validate(db, 1, &root).unwrap().1, data.len() as u64);
    let mut read = vec![];
    lease.file.read_to_end(&mut read).unwrap();
    assert_eq!(read, data);
    let after = c.usage().unwrap();
    assert_eq!(after.index_payload, usage.index_payload);
    assert_eq!(fs::read_dir(after.directory).unwrap().count(), 0);
    println!(
        "FIXTURE completed=65536 live_receipt=65536 managed=0->5->0 index_payload={} dedup_text={} dedup_records=2",
        usage.index_payload, row.bytes
    );
}

#[test]
fn a5_slot_metadata_requires_matching_file_and_rejects_destructive_scopes() {
    let (tmp, c) = sandbox();
    let dir = tmp
        .path()
        .join("engine-v1/1/.telegram_media_downloader/default");
    fs::create_dir_all(&dir).unwrap();
    assert_eq!(c.migrate(&dir), Err(IO));
    let path = dir.join(".preview-v1-0a8");
    let row = json!({"peer":"-2","message_id":3,"media_id":"document:4","size":131075});
    observe_playback(&c.db, 1, &row, 131072);
    assert_eq!(c.usage().unwrap().playback, 0);
    // Header + opaque payload only: not a live engine write or a decryptability test.
    let h = "28df3b3378749f62b7066f5ff4187e5c792b78e72bf91fc6b3be30863ce9270c";
    let mut bytes = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&h[i..i + 2], 16).unwrap())
        .collect::<Vec<_>>();
    bytes.extend([7; 96]);
    fs::write(&path, &bytes).unwrap();
    let active = File::open(&path).unwrap();
    let usage = c.usage().unwrap();
    assert_eq!(
        (usage.total, usage.playback, usage.managed),
        (bytes.len() as u64, bytes.len() as u64, 0)
    );
    assert_eq!(
        (usage.rows[0].peer.as_str(), usage.rows[0].category.as_str()),
        ("-2", "playback")
    );
    for kind in ["index", "dedup", "playback"] {
        let mut s = scope();
        s.categories.push(kind.into());
        assert_eq!(c.cleanup(s, None).unwrap_err(), INVALID);
        let mut k = key(1);
        k.category = kind.into();
        assert_eq!(c.put(k, 0, b"bad"), Err(INVALID));
    }
    c.put(key(1), 0, b"cover").unwrap();
    c.migrate(tmp.path()).unwrap();
    let p = c.cleanup(scope(), None).unwrap();
    c.cleanup(scope(), Some(p.token)).unwrap();
    let mut read = vec![];
    (&active).read_to_end(&mut read).unwrap();
    assert_eq!(read, bytes);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(fs::read_dir(c.root().unwrap().dir).unwrap().count(), 0);
    drop(active);
    fs::write(&path, [9; 99]).unwrap();
    assert_eq!(c.usage().unwrap().rows[0].peer, "unassigned");
    fs::remove_file(&path).unwrap();
    assert_eq!(c.usage().unwrap().total, 0);
    let blocks = dir.join(".preview-v2");
    fs::create_dir(&blocks).unwrap();
    fs::write(blocks.join(h), &bytes).unwrap();
    fs::write(blocks.join("0".repeat(64)), &bytes).unwrap();
    fs::write(blocks.join(format!("{h}.pending")), &bytes).unwrap();
    let usage = c.usage().unwrap();
    assert_eq!(usage.playback, bytes.len() as u64);
    assert_eq!(usage.rows[0].peer, "-2");
    println!(
        "FIXTURE slot_bytes={} managed=0->5->0 busy_slot_unchanged=true collision=unassigned missing=0",
        bytes.len()
    );
}
