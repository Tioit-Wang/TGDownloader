use super::*;
use crate::storage::catalog::{Key, Kind, Page, Resource, Source, Span, search::search};

#[test]
fn t1b_a3_two_completed_sources_one_removed_three_queries() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("db");
    let root = tmp.path().canonicalize().unwrap();
    let root = root.to_str().unwrap().to_owned();
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    for peer in [-1i64, -2] {
        db.call(move |c| {
            c.execute(
                "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,?,'{}',0)",
                [peer],
            )?;
            Ok(())
        })
        .unwrap();
        let t = db.catalog_ticket(1, peer).unwrap();
        let id = format!("document:{}", -peer);
        let r = Resource {
            key: Key {
                message: 1,
                item: 0,
            },
            published: 10,
            kind: Kind::Video,
            title: "same.mp4".into(),
            origin: peer.to_string(),
            version: id.clone(),
            sources: vec![Source {
                source: id.clone(),
                quality: "720p".into(),
            }],
        };
        let row = json!({"peer":peer.to_string(),"message_id":1,"media_id":id,"size":3,"kind":"video","name":"same.mp4","path":format!("{peer}/same.mp4")});
        db.catalog_commit_preview(
            t,
            Page {
                account: 1,
                peer,
                cursor: None,
                scanned: Span { lo: 1, hi: 1 },
                resources: vec![r],
            },
            vec![row.clone()],
        )
        .unwrap();
        assert_eq!(db.enqueue(1, root.clone(), vec![row]).unwrap(), 1);
        let job = db.claim_next(1, root.clone()).unwrap().unwrap();
        let file = tmp.path().join(job.row["path"].as_str().unwrap());
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"abc").unwrap();
        let digest: String = Sha256::digest(b"abc")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert!(db.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":3,"sha256":digest,"reused":0,"ms":1})).unwrap());
    }
    // Both receipts predate removal. Do not bypass the queue's legitimate
    // refusal to claim new work for an already removed relationship.
    db.call(|c| {
        assert_eq!(c.execute("UPDATE tracked_groups SET removed_at=unixepoch(),revision=revision+1 WHERE account=1 AND peer=-2",[])?,1);
        Ok(())
    }).unwrap();
    let conn = reader(&path).unwrap();
    for include in [false, true] {
        let query =
            serde_json::from_value(json!({"text":"same.mp4","includeRemoved":include})).unwrap();
        let result = search(&conn, 1, &root, query).unwrap();
        let count = if include { 2 } else { 1 };
        assert_eq!(result["matched"], count);
        assert_eq!(result["counts"]["video"], count);
        assert_eq!(result["rows"].as_array().unwrap().len(), count);
        assert!(
            result["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["catalog"]["local"] == "available")
        );
        assert_eq!(
            result["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["removed"] == true),
            include
        );
    }
    let result=page(&conn,1,&root,&json!({"before":0,"query":"same.mp4","peer":"","format":"mp4","min":0,"max":0,"from":0,"to":0,"favorites":false})).unwrap();
    assert_eq!(result["rows"].as_array().unwrap().len(), 2);
    assert_ne!(result["rows"][0]["peer"], result["rows"][1]["peer"]);
    assert!(
        db.queue_rows(1, root)
            .unwrap()
            .iter()
            .all(|r| r["state"] == "completed")
    );
    println!(
        "FIXTURE T1b-A3 same SQLite file, completed receipts=2, local default/include/library=1/2/2, automatic waiting=0"
    );
}
