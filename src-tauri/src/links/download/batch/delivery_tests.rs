use super::*;
use crate::storage::queue::Control;

#[test]
fn publication_recovery_and_bound_interruptions() {
    for case in ["ok", "none", "tokenWrong", "changed", "low", "lowWrong"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("media");
        let data = tmp.path().join("app");
        std::fs::create_dir_all(root.join("-10")).unwrap();
        std::fs::create_dir(&data).unwrap();
        let dir = root.to_str().unwrap().to_owned();
        let path = data.join("db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.quota(1, Some([3, 3, 0, 0])).unwrap();
        let row = json!({"peer":"-10","message_id":1,"media_id":"photo:1","size":3,"path":"-10/1_photo_1.jpg"});
        db.enqueue(1, dir.clone(), vec![row]).unwrap();
        let low = case.starts_with("low");
        if !low {
            let job = db.claim_next(1, dir.clone()).unwrap().unwrap();
            let key = db.reserve(&job).unwrap().unwrap();
            assert!(db.delivery_token(&job, Some(key)).unwrap().is_some());
            assert!(db.delivery_token(&job, Some(key + 1)).unwrap().is_none());
            let mut wrong = job.clone();
            wrong.row["media_id"] = json!("photo:2");
            assert!(db.delivery_token(&wrong, Some(key)).unwrap().is_none());
            let file = root.join(job.row["path"].as_str().unwrap());
            std::fs::write(file, if case == "changed" { b"222" } else { b"111" }).unwrap();
        }
        drop(db);
        let db = Store::open(&path).unwrap();
        if !low {
            assert_eq!(db.recover_queue(1).unwrap(), 1);
            assert!(db.control(1, 1, Control::Resume).unwrap());
        }
        let events = Channel::new(|_| Ok(()));
        let batch = Batch {
            db: &db,
            root: &root,
            data: &data,
            user: 1,
            events: &events,
        };
        let mut worker = crate::ipc::tests::open(&format!("batchProof:{case}")).unwrap();
        let out = batch
            .run_with(&mut worker, 1, disk::test_guard)
            .unwrap()
            .unwrap();
        assert_eq!(
            out.completed,
            usize::from(case == "ok"),
            "{case}: {:?}",
            out.error
        );
        let quota = db.quota(1, None).unwrap();
        assert_eq!(quota["today"], if case == "low" { 1 } else { 3 }, "{case}");
        assert_eq!(
            quota["confirmed"],
            match case {
                "ok" => 3,
                "low" => 1,
                _ => 0,
            },
            "{case}"
        );
        let rows = db.queue_rows(1, dir).unwrap();
        assert_eq!(rows[0]["spaceBlocked"] == true, low, "{case}");
        assert!(!rows[0].to_string().contains("delivery_token"));
    }
}
