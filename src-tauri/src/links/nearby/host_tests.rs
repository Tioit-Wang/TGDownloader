//! Offline host boundary: use production parser, dispatcher, transactions and queue writer.
use super::*;
use crate::links::{layout, media};
use crate::storage::{
    Store,
    catalog::{Span, search},
    dedup::Cover,
};
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::path::Path;

// `stage` is private to download. Compile its source unchanged here rather than
// widening its production visibility or replacing its UPDATE with test SQL.
#[path = "../download/subscriptions.rs"]
mod writer;

fn digest(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn fixture() -> (tempfile::TempDir, Store, String) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    std::fs::create_dir(&root).unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &root).unwrap();
    db.catalog_ticket(1, -7).unwrap();
    let raw = root.to_str().unwrap().to_owned();
    db.call(move |c| {
        c.execute("INSERT INTO workspace_roots VALUES(1,?)", [raw])?;
        c.execute_batch(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1);
        INSERT INTO tracking_grants VALUES(1,-7,1,1);
        INSERT INTO tracking_grant_scope SELECT 1,-7,root,1,1,'inherit',0 FROM catalog_roots;
        INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,1);",
        )?;
        Ok(())
    })
    .unwrap();
    (tmp, db, root.to_str().unwrap().to_owned())
}

#[test]
fn real_probes_gap_continuation_and_revocation() {
    let (_tmp, db, _) = fixture();
    let (generation, revision, _) = db.browse_scope(1, -7, None, false).unwrap();
    let grant = (generation, revision, None);
    let t = db.catalog_ticket(1, -7).unwrap();
    let raw = |before: i64| {
        let items=(before-32..before).rev().map(|id|json!({"id":id,"date":id*10,"chat":{"id":"-7","protected":false},"protected":false,"media":{"id":format!("document:{id}"),"kind":"video","size":512,"mime":"video/mp4"}})).collect::<Vec<_>>();
        json!({"items":items,"next_cursor":before-32})
    };
    let permit = dispatch::direct(-7, Work::Screen).unwrap();
    let (head, rows) = intake::scanned_page(t, raw(1001), None).unwrap().unwrap();
    let t = db
        .catalog_commit_nearby(t, head, rows, grant.clone())
        .unwrap();
    let probe = |target| {
        seek(t, 1000, target, target, |q| {
            permit.before_send(|| db.browse_scope(1, -7, None, false).map(|_| ()))?;
            Ok(raw(q["page"]["cursor"].as_i64().unwrap()))
        })
        .unwrap()
        .unwrap()
    };
    let (late, older) = probe(2110);
    let (early, newer) = probe(5000);
    let t2 = db
        .catalog_commit_nearby(t, early, newer, grant.clone())
        .unwrap();
    assert!(
        db.catalog_commit_nearby(t, late.clone(), older.clone(), grant.clone())
            .is_err()
    );
    let before = db.catalog_progress(t2).unwrap();
    assert_eq!(before.gaps, vec![Span { lo: 501, hi: 968 }]);
    let (page, rows) = intake::scanned_page(t2, raw(969), Some(969))
        .unwrap()
        .unwrap();
    let t3 = db.catalog_commit_preview(t2, page, rows).unwrap();
    assert_eq!(db.catalog_progress(t3).unwrap().next, Some(936));
    db.call(|c| {
        c.execute("UPDATE tracked_groups SET revision=revision+1", [])?;
        Ok(())
    })
    .unwrap();
    assert!(db.catalog_commit_nearby(t3, late, older, grant).is_err());
    assert_eq!(
        db.catalog_progress(t3).unwrap().gaps,
        vec![Span { lo: 501, hi: 936 }]
    );
    println!(
        "A2 host 969..1000 + 469..500; stale 203..234 rejected; gap 501..968 -> 501..936; revoked commit rejected"
    );
}

#[test]
fn subscription_stage_to_similar_with_unmarked_control() {
    let (tmp, db, root) = fixture();
    let row = |id| json!({"peer":"-7","message_id":id,"media_id":format!("document:{id}"),"size":9,"path":format!("{id}.mp4"),"kind":"video","mime":"video/mp4","width":1280,"height":720,"duration":30});
    let rows = [row(1), row(2), row(3)];
    let first = rows[0].clone();
    db.call(move|c|{
        for r in rows {
            let n=r["message_id"].as_i64().unwrap();
            c.execute("INSERT INTO catalog_items SELECT ?,id,?,0,?,'video','','','document:'||?,'normal' FROM catalog_groups",[n;4])?;
            c.execute("INSERT INTO catalog_versions(resource,version) VALUES(?,'document:'||?)",[n,n])?;
            c.execute("INSERT INTO catalog_sources VALUES(?,'document:'||?,'document:'||?,'720p')",[n,n,n])?;
            c.execute("INSERT INTO catalog_display VALUES(?,'document:'||?,?)",params![n,n,r.to_string()])?;
            if n>1 {c.execute("INSERT INTO discovery_candidates SELECT 1,-7,1,?,0,'document:'||?,'document:'||?,2,0,root,'',NULL,? FROM catalog_roots",params![n,n,n,r.to_string()])?;}
        }
        Ok(())
    }).unwrap();
    let path = Path::new(&root).join("1.mp4");
    std::fs::write(&path, b"synthetic").unwrap();
    db.enqueue_legacy_fixture(1, root.clone(), vec![first])
        .unwrap();
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    assert!(db.complete_job(job,json!({"file":path.canonicalize().unwrap(),"bytes":9,"sha256":digest(b"synthetic"),"reused":0,"ms":1})).unwrap());
    db.index_completed(1, &root, 1).unwrap();
    let img = image::GrayImage::from_fn(9, 8, |x, y| {
        image::Luma([if (x + y) % 2 == 0 { 240 } else { 10 }])
    });
    let hash = Cover::from_cache(&img, false).unwrap().dhash as i64;
    let cache = tmp.path().canonicalize().unwrap();
    let name = "a".repeat(32) + ".bin";
    img.save_with_format(cache.join(&name), image::ImageFormat::Png)
        .unwrap();
    let bytes = std::fs::read(cache.join(&name)).unwrap();
    let (mut a, mut b) = (0x811c9dc5u32, 0x9e3779b9u32);
    for x in format!("tgd-collection-v1:{}", json!(["1", root])).encode_utf16() {
        a = (a ^ x as u32).wrapping_mul(0x01000193);
        b = (b ^ x as u32).wrapping_mul(0x85ebca6b).rotate_left(13);
    }
    let key = json!([
        format!("{a:08x}{b:08x}"),
        "-7",
        2,
        0,
        "document:2",
        "document:2",
        9,
        null,
        "video"
    ])
    .to_string();
    db.call(move |c| {
        c.execute(
            "INSERT INTO preview_root(account,path) VALUES(1,?)",
            [cache.to_str()],
        )?;
        c.execute(
            "INSERT INTO preview_blob VALUES(1,?,?,?)",
            params![digest(&bytes), name, bytes.len() as i64],
        )?;
        c.execute("UPDATE video_sources SET dhash=?,weak=0", [hash])?;
        c.execute(
            "INSERT INTO preview_ref SELECT 1,'-7',?,'cover','jpeg',digest,0 FROM preview_blob",
            [key],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(writer::stage(&db, 1, root.clone()).unwrap(), 2);
    assert_eq!(writer::stage(&db, 1, root.clone()).unwrap(), 0);
    let canonical = Path::new(&root).canonicalize().unwrap();
    db.call(move|c|{
        let input=serde_json::from_value(json!({"peer":"-7","category":"video","from":2,"to":3,"minBytes":9,"maxBytes":9,"status":"similar"})).unwrap();
        let result=search::search(c,1,canonical.to_str().unwrap(),input)?;
        assert_eq!(result["matched"],1);
        assert_eq!(result["rows"][0]["message_id"],2);
        assert!(c.prepare("SELECT 1 FROM subscription_routes r JOIN tasks t USING(candidate_id) WHERE r.message=2 AND relation='similar' AND t.dedup_mark=1 AND t.origin='subscription'")?.exists([])?);
        Ok(())
    }).unwrap();
    println!("A3 T5c stage=2 replay=0 similar=[2] no-preview control=3");
}
