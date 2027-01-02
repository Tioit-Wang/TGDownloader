//! Convert a persisted, authorized decision to a queue row. Never trust a
//! cached destination. Live metadata is checked again by validate_source.
use super::*;
use crate::storage::{
    self,
    routing::{Decision, route},
};
use rusqlite::{TransactionBehavior, params};

fn selected(row: &Value, source: &str, directory: &str) -> Result<Value> {
    let selected = std::iter::once(row)
        .chain(row["variants"].as_array().into_iter().flatten())
        .find(|v| v["media_id"] == source)
        .ok_or("来源已变更")?;
    let kind = if source.starts_with("photo:") {
        "photo"
    } else {
        "document"
    };
    let msg = json!({"id":row["message_id"],"date":row["date"],"protected":false,
        "chat":{"id":row["peer"],"protected":false},
        "media":{"id":source,"kind":kind,"size":selected["size"],"mime":selected.get("mime").unwrap_or(&row["mime"])}});
    if !row["downloadBlocked"].is_null() || directory.contains(['{', '}']) {
        return Err("来源或目录无效");
    }
    let template = if directory.is_empty() {
        layout::LEGACY.to_owned()
    } else {
        format!("{directory}/{{group}}/{{file}}")
    };
    layout::apply(&template, &msg, media(&msg)?)
}

pub(super) fn stage(db: &Store, account: i64, root: String) -> storage::Result<usize> {
    let canonical = Path::new(&root)
        .canonicalize()
        .ok()
        .and_then(|p| p.into_os_string().into_string().ok())
        .ok_or(storage::Error::StalePage)?;
    db.call(move |db|{
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let pending={
            let mut q=tx.prepare("SELECT c.cid FROM routing_authorized c
                LEFT JOIN subscription_routes r ON r.candidate_id=c.cid
                WHERE c.account=? AND c.root=? AND c.workspace=? AND coalesce(r.action,'download') IN ('download','reuse')
                AND NOT EXISTS(SELECT 1 FROM dispatched_candidates x WHERE x.candidate_id=c.cid)
                ORDER BY c.published,c.cid LIMIT 24")?;
            q.query_map(params![account,canonical,root],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut count=0;
        for id in pending {
            let marked=match route(&tx,id)? {
                Decision::Review=>continue,
                Decision::Download{marked}=>marked,
                Decision::Reuse{..}=>false, // reuse::find verifies the live file; never trust a route alone.
            };
            // Automatic quality may have selected a different, verified source.
            // Build the queue row only from the final authorized route.
            let (source,directory,raw):(String,String,String)=tx.query_row(
                "SELECT v.source,c.directory,c.metadata FROM valid_candidates v
                 JOIN discovery_candidates c ON c.rowid=v.cid WHERE v.cid=? AND v.account=? AND v.root=?",
                params![id,account,root],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            let row:Value=serde_json::from_str(&raw).map_err(|_|storage::Error::StalePage)?;
            let item=selected(&row,&source,&directory).map_err(|_|storage::Error::StalePage)?;
            let n=Store::insert_from(&tx,account,&root,vec![item],"subscription",Some(id))?;
            if marked && n==1 {tx.execute("UPDATE tasks SET dedup_mark=1 WHERE candidate_id=?",[id])?;}
            tx.execute("INSERT INTO dispatched_candidates(candidate_id) VALUES(?)",[id])?;
            count+=n;
        }
        tx.commit()?;
        Ok(count)
    })
}

#[test]
fn alternate_source_reconstructs_path_and_size() {
    let row = json!({"peer":"-7","message_id":9,"media_id":"document:1","size":150,"mime":"video/mp4","path":"../untrusted","variants":[{"media_id":"document:2","size":75,"mime":"video/webm"}]});
    let item = selected(&row, "document:2", "分类").unwrap();
    assert_eq!(item["path"], "分类/-7/9_document_2.webm");
    assert_eq!(item["size"], 75);
    assert!(selected(&row, "document:3", "").is_err());
    assert!(selected(&row, "document:1", "../outside").is_err());
}

#[test]
fn mixed_sources_grant_race_and_lease_order() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("media");
    std::fs::create_dir(&base).unwrap();
    let root = base.to_str().unwrap().to_owned();
    let db = Store::open(&dir.path().join("queue.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &base).unwrap();
    db.catalog_ticket(1, -7).unwrap();
    let raw = root.clone();
    db.call(move|c|{
        let tx=c.transaction()?;
        tx.execute("INSERT INTO workspace_roots VALUES(1,?)",[&raw])?;
        tx.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1);
          INSERT INTO tracking_grants VALUES(1,-7,1,1);
          INSERT INTO tracking_grant_scope SELECT 1,-7,root,1,1,'inherit',0 FROM catalog_roots;
          INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,1);")?;
        for n in 2..=8 {
            let key=format!("document:{n}");
            let row=json!({"peer":"-7","message_id":n,"media_id":key,"size":75,"kind":"video","mime":"video/mp4","path":format!("-7/{n}.mp4")});
            if n<5 {
                tx.execute("INSERT INTO discovery_candidates SELECT 1,-7,1,?,0,?,?,2,0,root,'',NULL,? FROM catalog_roots",params![n as i64,key,key,row.to_string()])?;
            }else{
                Store::insert_from(&tx,1,&raw,vec![row],["manual","history","bot","legacy"][n-5],None)?;
            }
        }
        tx.commit()?;Ok(())
    }).unwrap();
    let automatic = || db.claim_scoped(1, root.clone(), true).unwrap();
    let manual = automatic().unwrap();
    assert_eq!(manual.row["message_id"], 5);
    assert_eq!(automatic().unwrap().row["message_id"], 6);
    assert_eq!(automatic().unwrap().row["message_id"], 7);
    assert!(automatic().is_none());
    assert_eq!(stage(&db, 1, root.clone()).unwrap(), 3);
    assert_eq!(stage(&db, 1, root.clone()).unwrap(), 0);
    let first = automatic().unwrap();
    assert_eq!(first.row["message_id"], 2);
    assert!(db.start_transfer(&first).unwrap());
    let pending = automatic().unwrap();
    db.call(|c| {
        c.execute(
            "UPDATE tracking_grants SET enabled=0,revision=revision+1",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(db.active(&first).unwrap() && db.active(&manual).unwrap());
    assert!(!db.start_transfer(&pending).unwrap());
    assert!(automatic().is_none());
    let rows = db.queue_rows(1, root).unwrap();
    assert_eq!(
        rows.iter()
            .filter(|r| r["origin"] == "subscription" && r["state"] == "paused")
            .count(),
        2
    );
    assert_eq!(rows.iter().filter(|r| r["state"] == "waiting").count(), 1);
}

#[cfg(test)]
mod q50 {
    use super::*;
    use std::fs;

    fn fixture(case: &'static str) -> (tempfile::TempDir, Store, String) {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("media");
        fs::create_dir(&base).unwrap();
        let root = base.to_str().unwrap().to_owned();
        let db = Store::open(&dir.path().join("queue.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &base).unwrap();
        db.catalog_ticket(1, -7).unwrap();
        let raw = root.clone();
        let media = db.call(move |c| {
            c.execute("INSERT INTO workspace_roots VALUES(1,?)", [raw])?;
            c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1);
                INSERT INTO tracking_grants VALUES(1,-7,1,1);
                INSERT INTO tracking_grant_scope SELECT 1,-7,root,1,1,'inherit',0 FROM catalog_roots;
                INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-7,1,1);
                INSERT INTO catalog_items SELECT 1,id,1,0,1,'video','','','document:2','normal' FROM catalog_groups;
                INSERT INTO catalog_items SELECT 2,id,2,0,2,'video','','','document:2','normal' FROM catalog_groups;
                INSERT INTO catalog_versions(resource,version) VALUES(1,'document:2'),(2,'document:2');
                INSERT INTO catalog_sources VALUES(1,'document:2','document:1','720p'),
                    (2,'document:2','document:2','480p'),(2,'document:2','document:1','720p');")?;
            let mut row=json!({"id":"document:2","name":"sample.mp4","kind":"video","duration":30,
                "size":2,"width":854,"height":480,"mime":"video/mp4","variants":[
                {"media_id":"document:1","size":3,"width":1280,"height":720,"mime":"video/webm"}]});
            match case {
                "explicit" | "default" | "original" => {
                    let mut rule = serde_json::to_value(storage::discovery::Rule::default()).unwrap();
                    if case != "original" { rule["quality"] = json!("480p"); }
                    c.execute("INSERT INTO discovery_rules VALUES(1,-7,1,2,?,?)",
                        params![(case!="default").then(||rule.to_string()),(case=="default").then(||rule.to_string())])?;
                }
                "upgrade" => {
                    row["height"]=json!(1080); row["width"]=json!(1920);
                    c.execute("UPDATE catalog_sources SET quality='1080p' WHERE source='document:2'",[])?;
                }
                "absent" => { row["variants"]=json!([]); row["size"]=json!(3); }
                "size" => row["variants"][0]["size"]=json!(4),
                "catalog" => {c.execute("DELETE FROM catalog_sources WHERE resource=2 AND source='document:1'",[])?;}
                "version" => c.execute_batch("INSERT INTO catalog_versions(resource,version) VALUES(1,'old');
                    UPDATE catalog_items SET current_version='old' WHERE id=1;
                    UPDATE catalog_sources SET version='old' WHERE resource=1;")?,
                _ => {}
            }
            Ok(row)
        }).unwrap();
        let page = json!({"items":[{"id":2,"date":2,"protected":false,
            "chat":{"id":"-7","protected":false},"media":media}],"next_cursor":2});
        crate::links::discovery::commit(&db, db.discovery_fence(1, -7).unwrap(), page).unwrap();
        db.enqueue_legacy_fixture(1,root.clone(),vec![json!({"peer":"-7","message_id":1,"media_id":"document:1","size":3,"path":"local.webm"})]).unwrap();
        let local = db.claim_next(1, root.clone()).unwrap().unwrap();
        let file = base.join("local.webm");
        fs::write(&file, b"abc").unwrap();
        assert!(db.complete_job(local,json!({"file":file.canonicalize().unwrap(),"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","bytes":3,"reused":0,"ms":1})).unwrap());
        if case == "corrupt" {
            fs::write(&file, b"xyz").unwrap();
        }
        if case == "missing" {
            fs::remove_file(file).unwrap();
        }
        (dir, db, root)
    }

    #[test]
    fn automatic_higher_stage_claim_reuse() {
        for case in [
            "auto", "explicit", "default", "original", "upgrade", "absent", "size", "catalog",
            "version", "missing", "corrupt", "revoked", "repinned",
        ] {
            let (_dir, db, root) = fixture(case);
            assert_eq!(stage(&db, 1, root.clone()).unwrap(), 1, "{case}");
            assert_eq!(stage(&db, 1, root.clone()).unwrap(), 0);
            let job = db.claim_scoped(1, root.clone(), true).unwrap().unwrap();
            let promoted = matches!(case, "auto" | "revoked" | "repinned");
            assert_eq!(
                job.row["media_id"],
                if promoted { "document:1" } else { "document:2" },
                "{case}"
            );
            db.call(move|c|{
                assert!(c.prepare("SELECT 1 FROM valid_candidates v JOIN discovery_candidates d ON d.rowid=v.cid
                    JOIN subscription_routes z ON z.candidate_id=v.cid JOIN discovery_activity a ON a.candidate=v.cid
                    JOIN tasks t ON t.candidate_id=v.cid WHERE a.version=d.version AND a.rule_revision=d.rule_revision
                    AND t.media=v.source AND z.action=? AND json_extract(d.metadata,'$.media_id')='document:2'
                    AND (?2=0 OR (z.relation='exact' AND z.task_id=1 AND json_extract(z.evidence,'$.promotedFrom')='document:2'))")?
                    .exists(params![if promoted {"reuse"} else {"download"},promoted])?,"{case}");
                Ok(())
            }).unwrap();
            if promoted {
                assert_eq!(job.row["size"], 3);
                let path = job.row["path"].as_str().unwrap();
                assert!(path.starts_with("-7/2_document_1-") && path.ends_with(".webm"));
            }
            if case == "revoked" {
                db.call(|c| {
                    c.execute(
                        "UPDATE tracking_grants SET enabled=0,revision=revision+1",
                        [],
                    )?;
                    Ok(())
                })
                .unwrap();
                assert!(!db.start_transfer(&job).unwrap());
            } else {
                assert!(db.start_transfer(&job).unwrap());
            }
            let find = || {
                let target = job.clone();
                db.call(move |c| {
                    let tx = c.transaction()?;
                    storage::sharing::candidates(&tx, &target)
                })
                .unwrap()
                .into_iter()
                .find(|v| v.root == root && v.open().is_ok())
                .map(|v| {
                    json!({"file":v.path,"sha256":v.digest,"bytes":v.bytes,
                        "reused":v.bytes,"sharing_generation":v.generation,"ms":1})
                })
            };
            let found = find();
            assert_eq!(
                found.is_some(),
                matches!(case, "auto" | "repinned"),
                "{case}"
            );
            if case == "repinned" {
                db.call(|c| {
                    c.execute("UPDATE subscription_routes SET task_id=99", [])?;
                    Ok(())
                })
                .unwrap();
                assert!(find().is_none());
                assert!(!db.complete_job(job, found.unwrap()).unwrap_or(false));
            } else if let Some(receipt) = found {
                assert!(db.complete_job(job, receipt).unwrap());
            }
            db.call(move|c|{
                assert!(!c.prepare("SELECT 1 FROM receipts WHERE media='document:2'")?.exists([])?);
                assert_eq!(c.prepare("SELECT 1 FROM receipts WHERE message=2 AND media='document:1'")?.exists([])?,case=="auto");
                assert_eq!(c.prepare("SELECT 1 FROM discovery_events WHERE result='duplicate' AND reason='reused'")?.exists([])?,case=="auto");
                Ok(())
            }).unwrap();
            println!(
                "T5c Q50 {case}: promoted={promoted}, committed={}",
                case == "auto"
            );
        }
    }
}
