use super::*;
use crate::storage::queue::allocated_path;

/// Rebuild the whole target, not just the suffix, from the selected live source.
/// claim_next supplies the account and persisted slot; never infer legacy status
/// by checking whether the submitted path happens to lack a suffix.
pub(super) fn validate(row: &Value, original: &Value) -> Result<()> {
    let message = resolve_version(original, row["media_id"].as_str().ok_or("媒体标识缺失")?)?;
    let mut fresh = layout::apply(
        row["layout"].as_str().ok_or("模板缺失")?,
        &message,
        media(&message)?,
    )?;
    let account = row["path_account"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or("账号缺失")?;
    let slot = row.get("path_slot").ok_or("路径分配缺失")?;
    if !slot.is_null() {
        let slot = slot
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or("路径分配无效")?;
        fresh["path"] = json!(allocated_path(account, &fresh, slot).map_err(|_| "路径分配无效")?);
    }
    if fresh["path"] != row["path"]
        || fresh["peer"] != row["peer"]
        || fresh["message_id"] != row["message_id"]
        || fresh["size"] != row["size"]
        || fresh["media_id"] != row["media_id"]
    {
        return Err("媒体已变更，请重新预览");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn assigned_and_legacy_paths_are_not_interchangeable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let db = Store::open(&dir.path().join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.register(2, "b".repeat(64)).unwrap();
        let mut m = json!({"id":9,"date":1704067199,"protected":false,"chat":{"id":"-7","protected":false},
            "media":{"kind":"video","mime":"video/mp4","id":"document:11","size":3,
            "variants":[{"media_id":"document:12","size":3,"width":720}]}});
        let selected = resolve_version(&m, "document:12").unwrap();
        let mut row = layout::apply(
            "资料/{group}/{month}/备份_{file}",
            &selected,
            media(&selected).unwrap(),
        )
        .unwrap();
        row["path_account"] = json!(2);
        row["path_slot"] = json!(99);
        let occupied = dir.path().join(allocated_path(1, &row, 0).unwrap());
        fs::create_dir_all(occupied.parent().unwrap()).unwrap();
        fs::write(&occupied, b"abc").unwrap();
        db.enqueue(1, root.into(), vec![row.clone()]).unwrap();
        db.enqueue_legacy_fixture(2, root.into(), vec![row.clone()])
            .unwrap();
        let new = db.claim_next(1, root.into()).unwrap().unwrap().row;
        let old = db.claim_next(2, root.into()).unwrap().unwrap().row;
        assert_eq!(new["path_account"], 1);
        assert_eq!(new["path_slot"], 1);
        assert_eq!(new["path"], allocated_path(1, &row, 1).unwrap());
        assert_eq!(old["path"], row["path"]);
        assert!(old["path_slot"].is_null());
        m["text"] = json!("changed");
        for (valid, wrong) in [(&new, &old), (&old, &new)] {
            validate(valid, &m).unwrap();
            for (field, value) in [
                ("path", wrong["path"].clone()),
                ("layout", json!(layout::LEGACY)),
                ("path", json!("../x")),
                ("media_id", json!("document:11")),
                ("size", json!(4)),
                ("message_id", json!(10)),
                ("peer", json!("-11")),
            ] {
                let mut forged = valid.clone();
                forged[field] = value;
                assert!(validate(&forged, &m).is_err(), "{field}");
            }
        }
        for (field, value) in [
            ("path_account", json!(2)),
            ("path_slot", json!(0)),
            ("path_slot", json!(257)),
            ("path_slot", Value::Null),
        ] {
            let mut forged = new.clone();
            forged[field] = value;
            assert!(validate(&forged, &m).is_err());
        }
        m["protected"] = json!(true);
        m["expiring"] = json!(false);
        validate(&old, &m).unwrap();
        validate(&new, &m).unwrap();
        m["expiring"] = json!(true);
        assert!(validate(&old, &m).is_err());
        assert!(validate(&new, &m).is_err());
        let digest = |bytes: &[u8]| {
            Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        let before = digest(b"abc");
        let after = digest(&fs::read(occupied).unwrap());
        assert_eq!(before, after);
        println!("PATHS A2 old_digest={before} after={after} actual_source=12 primary=11 slot=1");
    }

    #[test]
    fn placeholder_after_claim_must_not_be_adopted_even_with_matching_digest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("media");
        let data = dir.path().join("app");
        fs::create_dir_all(root.join("-7")).unwrap();
        fs::create_dir(&data).unwrap();
        let db = Store::open(&data.join("tasks.db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        let name = root.to_str().unwrap();
        let row = json!({"peer":"-7","message_id":1,"media_id":"photo:8","size":3,"path":"-7/1_photo_8.jpg"});
        db.enqueue(1, name.into(), vec![row]).unwrap();
        let job = db.claim_next(1, name.into()).unwrap().unwrap();
        let path = root.join(job.row["path"].as_str().unwrap());
        fs::write(&path, b"abc").unwrap();
        assert!(matches!(
            disk::Guard::new(&db, &root, &data, &job.row),
            Err("目标文件存在，不会覆盖")
        ));
        let reply = json!({"bytes":3,"reused_bytes":3,"skipped":true,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
        assert!(verify(&root, &job.row, &reply).is_err());
        let fake = json!({"file":path.canonicalize().unwrap(),"bytes":3,"reused":0,"ms":1,"sha256":reply["sha256"]});
        for (field, bad) in [
            ("path", json!("other.jpg")),
            ("media_id", json!("photo:9")),
            ("path_slot", Value::Null),
        ] {
            let mut forged = job.clone();
            forged.row[field] = bad;
            assert!(!db.complete_job(forged, fake.clone()).unwrap());
        }
        assert!(db.active(&job).unwrap());
        assert!(
            reuse::find(&db, &root, &job, Instant::now())
                .unwrap()
                .is_none()
        );
        assert_eq!(fs::read(path).unwrap(), b"abc");
        assert_eq!(
            db.call(|c| Ok(
                c.query_row("SELECT count(*) FROM receipts", [], |r| r.get::<_, i64>(0))?
            ))
            .unwrap(),
            0
        );
    }
}
