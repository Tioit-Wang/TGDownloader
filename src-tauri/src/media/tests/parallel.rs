use super::*;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::mpsc::channel;
use std::time::Duration;

#[test]
fn receipts_commit_during_scan_and_thumbnail_generation() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("app");
    let root = tmp.path().join("media");
    std::fs::create_dir_all(root.join("-10")).unwrap();
    std::fs::create_dir(&data).unwrap();
    let dir = root.to_str().unwrap().to_owned();
    let path = data.join("db");
    let store = Store::open(&path).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    store.quota(1, Some([100, 100, 0, 0])).unwrap();
    let base = dir.clone();
    store.call(move|c|{let tx=c.transaction()?;
 tx.execute("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<100000) INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative) SELECT 1,-77,i,'seed:'||i,10,'completed',?,'seed/'||i||'.jpg' FROM ids",[base])?;
 tx.execute_batch("INSERT INTO receipts(account,peer,message,media,path,bytes,digest,reused,elapsed_ms) SELECT account,CAST(peer AS TEXT),message,media,relative,bytes,printf('%064d',message),0,1 FROM tasks;")?;tx.commit()?;Ok(())}).unwrap();
    let rows=(1..=2).map(|id|{
 let name=format!("-10/{id}_photo_{id}.jpg");
 json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":name})}).collect();
    store.enqueue(1, dir.clone(), rows).unwrap();
    for id in 1..=2 {
        let row = json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"path":format!("-10/{id}_photo_{id}.jpg")});
        let path = crate::storage::queue::allocated_path(1, &row, 0).unwrap();
        std::fs::write(root.join(path), id.to_string().repeat(3)).unwrap();
    }
    let png = root.join("generated.png");
    let pages = AtomicUsize::new(0);
    let covers = AtomicUsize::new(0);
    let (ready, rx) = channel();
    let scan_ready = ready.clone();
    let start = Instant::now();
    std::thread::scope(|s| {
        let scan=s.spawn(||{
 let db=reader(&path).unwrap();db.execute_batch("BEGIN").unwrap();
 let mut f=json!({"before":0,"query":"","peer":"","format":"","min":0,"max":0,"from":0,"to":0,"favorites":false});
 let mut count=0;
 loop {
 let result=page(&db,1,&dir,&f).unwrap();let rows=result["rows"].as_array().unwrap();
 for row in rows{assert_eq!(row["id"],100000-count);count+=1;}
 if pages.fetch_add(1,SeqCst)==0{scan_ready.send(()).unwrap()}
 if result["more"]==false{break}
 f["before"]=rows.last().unwrap()["id"].clone();
 }
 assert_eq!(count,100000);db.execute_batch("COMMIT").unwrap();
 });
        let images = s.spawn(|| {
            for i in 0..24 {
                let image = image::RgbImage::from_pixel(1024, 768, image::Rgb([i, 42, 77]));
                image.save(&png).unwrap();
                let hash = Sha256::digest(std::fs::read(&png).unwrap())
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                assert!(
                    thumb(&png, &hash)
                        .unwrap()
                        .starts_with("data:image/jpeg;base64,")
                );
                if covers.fetch_add(1, SeqCst) == 0 {
                    ready.send(()).unwrap()
                }
            }
        });
        for _ in 0..2 {
            rx.recv_timeout(Duration::from_secs(30)).unwrap();
        }
        let begin = Instant::now();
        crate::links::download::test_pair(&store, &root, &data, "batch");
        let db = reader(&path).unwrap();
        let n: i64 = db
            .query_row(
                "SELECT count(*) FROM receipts WHERE account=1 AND peer='-10' AND bytes=3",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);
        let p = pages.load(SeqCst);
        let t = covers.load(SeqCst);
        println!(
            "mock pair committed in {:?}; while scanning page {p}/1667 and generating PNG thumbnails {t}/24",
            begin.elapsed()
        );
        assert!(!scan.is_finished() && !images.is_finished());
        assert_eq!(store.quota(1, None).unwrap()["confirmed"], 6);
        scan.join().unwrap();
        images.join().unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM receipts", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            100002
        );
    });
    assert_eq!(pages.load(SeqCst), 1667);
    assert_eq!(covers.load(SeqCst), 24);
    println!(
        "PASS 100000 stable snapshot rows, 100002 final receipts, 6 confirmed bytes, 24 unique thumbnails in {:?}",
        start.elapsed()
    );
}
