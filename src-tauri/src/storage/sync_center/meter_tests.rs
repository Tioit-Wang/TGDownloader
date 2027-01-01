//! No desktop, account, engine process or external network. Exercise the
//! production block cache, counters, SQLite scope fences and serialized rates.
use super::*;
use crate::links::browse::video_block;
use crate::storage::{
    dispatch::Signal,
    playback::{Phase, Sample},
    preview_cache::{Cache, Key},
    speed::{Download, WINDOW},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::Arc,
    time::Duration,
};

fn setup() -> (tempfile::TempDir, Arc<Store>, Scope, Dispatcher) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    fs::create_dir(&root).unwrap();
    let db = Arc::new(Store::open(&tmp.path().join("meter.db")).unwrap());
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &root).unwrap();
    let s = Scope {
        account: 1,
        generation: 2,
        root: root.to_str().unwrap().into(),
        canonical: root.canonicalize().unwrap().to_str().unwrap().into(),
    };
    let mut d = Dispatcher::new(Instant::now());
    d.signal(&db, 1, 2, Signal::Activity, Instant::now())
        .unwrap();
    (tmp, db, s, d)
}
fn rates(db: &Store, s: &Scope, d: &Dispatcher) -> Value {
    let mut snap = db.sync_snapshot(s).unwrap();
    snap.rates(db, d, s);
    let v = serde_json::to_value(snap).unwrap();
    json!([v["downloadBps"], v["playbackBps"], v["backgroundBps"]])
}

#[test]
fn one_loopback_part_many_ranges_and_reused_download_bytes() {
    let (_tmp, db, s, mut d) = setup();
    assert_eq!(rates(&db, &s, &d), json!([0, null, 0]));
    let scope = db.traffic_scope(1, &s.root).unwrap();
    let video = db.speed.video(scope.clone());
    let window = db.speed.downloads(Some(scope.clone()));
    let mut request = Download::default();
    let mut block = None;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let mut socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut peer = listener.accept().unwrap().0;
    let data = vec![42u8; 131072];
    let send = std::thread::spawn(move || peer.write_all(&data).unwrap());
    let mut reads = 0;
    for _ in 0..8 {
        video_block(&mut block, 0, 131100, Some(&video), || {
            reads += 1;
            let mut bytes = Vec::new();
            let received = socket.read_to_end(&mut bytes).unwrap();
            Some(json!({"data":STANDARD.encode(bytes),"fetchedBytes":received}))
        })
        .unwrap();
    }
    send.join().unwrap();
    assert_eq!(reads, 1);
    assert_eq!(block.as_ref().unwrap().1.len(), 131072);
    // A distinct tail request, served entirely from cache by the source.
    video_block(&mut block, 131072, 131100, Some(&video), || {
        Some(json!({"data":STANDARD.encode([7;28]),"fetchedBytes":0}))
    })
    .unwrap();
    let t = Instant::now();
    for total in [0, 8, 8, 4, 28, 28] {
        request.observe(&json!({"bytes":131100,"fetchedBytes":total}), t, &window);
    }
    // A disk-only progress frame and an ETA are not network receipts.
    request.observe(&json!({"bytes":999999,"bps":100000}), t, &window);
    d.idle_cover_payload(1, 2, 400, t);
    assert_eq!(rates(&db, &s, &d), json!([7, 32768, 100]));
    assert_eq!(db.speed.rates(&scope, t + WINDOW), (0, Some(0)));
    assert_eq!(d.idle_rates(1, 2, t + WINDOW).cover_payload_bps, 0);
    drop(video);
    assert_eq!(rates(&db, &s, &d), json!([7, null, 100]));
    println!(
        "G5 loopback requests={reads} ranges=8 window=4s bytes=[28,131072,400] B/s=[7,32768,100] expired=[0,0,0] closed=null"
    );
}

#[test]
fn cache_hover_disk_hash_and_real_migration_are_zero_not_idle() {
    let (tmp, db, s, mut d) = setup();
    let scope = db.traffic_scope(1, &s.root).unwrap();
    let sample = |seq, phase| Sample {
        session: "hover".into(),
        seq,
        phase,
        buffered: 9.0,
        reserve: None,
    };
    let now = Instant::now();
    d.report(sample(1, Phase::Connecting), now).unwrap();
    d.bind_stream("hover", scope.clone());
    d.report(sample(2, Phase::Playing), now).unwrap();
    let bytes = vec![7u8; 300000];
    let cache = Cache::open(db.clone(), 1, tmp.path().into(), s.root.clone().into()).unwrap();
    let key = Key {
        peer: "-1".into(),
        resource: "1:0:v1".into(),
        category: "cover".into(),
        variant: "jpeg".into(),
    };
    cache.put(key.clone(), 0, &bytes).unwrap();
    cache.migrate(tmp.path()).unwrap();
    assert_eq!(cache.read(key).unwrap().unwrap().data, bytes);
    let path = Path::new(&s.root).join("sample.mp4");
    fs::write(&path, &bytes).unwrap();
    db.enqueue_legacy_fixture(1,s.root.clone(),vec![json!({"peer":"-1","message_id":1,"media_id":"document:7","size":bytes.len(),"path":"sample.mp4"})]).unwrap();
    let job = db.claim_next(1, s.root.clone()).unwrap().unwrap();
    let id = job.id;
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"bytes":bytes.len(),"sha256":digest,"reused":0,"ms":1})).unwrap());
    db.index_completed(1, &s.root, id).unwrap();
    assert_eq!(rates(&db, &s, &d), json!([0, 0, 0]));
    assert!(!d.playing_in(&scope, now + Duration::from_secs(5)));
    d.report(sample(3, Phase::Ended), Instant::now()).unwrap();
    d.report(sample(2, Phase::Playing), Instant::now()).unwrap();
    assert_eq!(rates(&db, &s, &d), json!([0, null, 0]));
    println!(
        "G5 local hover migration=300000 hash=300000 cache read=300000 B/s=[0,0,0] ended=null"
    );
}

#[test]
fn stale_receipts_cannot_follow_relogin_root_aba_or_replacement() {
    let (tmp, db, mut s, d) = setup();
    let scope = db.traffic_scope(1, &s.root).unwrap();
    let player = db.speed.video(scope.clone());
    let window = db.speed.downloads(Some(scope));
    player.received(240, Instant::now());
    Download::default().observe(&json!({"fetchedBytes":40}), Instant::now(), &window);
    assert_eq!(rates(&db, &s, &d), json!([10, 60, 0]));
    assert!(db.traffic_scope(2, &s.root).is_none());
    let other = tmp.path().join("other");
    fs::create_dir(&other).unwrap();
    db.catalog_select_root(1, &other).unwrap();
    assert!(db.traffic_scope(1, &s.root).is_none());
    db.catalog_select_root(1, Path::new(&s.root)).unwrap();
    player.received(240, Instant::now());
    assert_eq!(rates(&db, &s, &d), json!([0, null, 0]));
    let next = db.speed.video(db.traffic_scope(1, &s.root).unwrap());
    player.received(999, Instant::now());
    assert_eq!(rates(&db, &s, &d), json!([0, 0, 0]));
    next.received(240, Instant::now());
    db.call(|c| Ok(c.execute_batch("UPDATE accounts SET binding=binding WHERE id=1")?))
        .unwrap();
    assert!(db.sync_snapshot(&s).is_err());
    s.generation += 1;
    next.received(240, Instant::now());
    assert_eq!(rates(&db, &s, &d), json!([0, null, null]));
    println!("G5 wrong account, root A-B-A, late player, generation change isolated");
}

#[test]
fn malformed_or_missing_receipts_never_turn_ipc_or_cache_into_traffic() {
    let (_tmp, db, s, d) = setup();
    let scope = db.traffic_scope(1, &s.root).unwrap();
    let video = db.speed.video(scope.clone());
    let data = STANDARD.encode([3; 28]);
    for reply in [
        json!({"data": data, "fetchedBytes": 0}),
        json!({"data": data}),
        json!({"data": data, "fetchedBytes": -1}),
        json!({"data": data, "fetchedBytes": 29}),
    ] {
        let mut block = None;
        video_block(&mut block, 0, 28, Some(&video), || Some(reply)).unwrap();
        assert_eq!(block.unwrap().1.len(), 28);
        assert_eq!(rates(&db, &s, &d), json!([0, 0, 0]));
    }
    let mut block = None;
    assert!(
        video_block(&mut block, 0, 28, Some(&video), || {
            Some(json!({"data":STANDARD.encode([3; 27]),"fetchedBytes":27}))
        })
        .is_none()
    );
    assert!(block.is_none());
    // A genuine separate fetch of the same offset counts again. Never
    // deduplicate solely by media identity, offset, or byte count.
    for _ in 0..2 {
        video_block(&mut None, 0, 28, Some(&video), || {
            Some(json!({"data": data, "fetchedBytes":28}))
        })
        .unwrap();
    }
    let window = db.speed.downloads(Some(scope.clone()));
    let now = Instant::now();
    for _ in 0..2 {
        let mut request = Download::default();
        for _ in 0..3 {
            request.observe(&json!({"fetchedBytes":20}), now, &window);
        }
    }
    assert_eq!(rates(&db, &s, &d), json!([10, 14, 0]));
    assert_eq!(db.speed.rates(&scope, now + WINDOW), (0, Some(0)));
    println!("G5 missing/invalid/disk=0 distinct requests bytes=[40,56,0] B/s=[10,14,0]");
}
