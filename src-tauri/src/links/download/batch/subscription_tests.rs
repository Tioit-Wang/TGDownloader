use super::*;

#[test]
fn subscription_start_remote_outcomes_and_yield() {
    for (mode, expected) in [
        ("deleted", "skipped"),
        ("wrong", "cooldown"),
        ("unknown", "cooldown"),
        ("network", "cooldown"),
        ("flood_wait", "cooldown"),
        ("channel_private", "paused"),
        ("content_protected", "paused"),
        ("chatProtected", "completed"),
        ("itemProtected", "completed"),
        ("legacyProtected", "paused"),
        ("expiring", "paused"),
        ("missingFlag", "cooldown"),
        ("yield", "waiting"),
        ("present", "completed"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("media");
        let data = dir.path().join("app");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir_all(root.join("-10")).unwrap();
        let raw = root.to_str().unwrap().to_string();
        let db = Store::open(&dir.path().join("db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, &root).unwrap();
        db.catalog_ticket(1, -10).unwrap();
        let path = raw.clone();
        db.call(move |c| {
            c.execute("INSERT INTO workspace_roots VALUES(1,?)",[path])?;
            c.execute_batch("INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-10,'{}',1);
              INSERT INTO tracking_grants VALUES(1,-10,1,1);
              INSERT INTO tracking_grant_scope SELECT 1,-10,root,1,1,'inherit',0 FROM catalog_roots;
              INSERT INTO discovery_state(account,peer,grant_revision,watermark) VALUES(1,-10,1,1);")?;
            let row=json!({"peer":"-10","message_id":2,"media_id":"photo:2","size":3,"kind":"image","mime":"image/jpeg","date":100});
            c.execute("INSERT INTO discovery_candidates SELECT 1,-10,1,2,0,'photo:2','photo:2',100,0,root,'',NULL,? FROM catalog_roots",[row.to_string()])?;
            Ok(())
        }).unwrap();
        assert_eq!(subscriptions::stage(&db, 1, raw.clone()).unwrap(), 1);
        let path = root.join(
            db.queue_rows(1, raw.clone()).unwrap()[0]["path"]
                .as_str()
                .unwrap(),
        );
        std::fs::write(&path, b"222").unwrap();
        let events = Channel::new(|_| Ok(()));
        let batch = Batch {
            db: &db,
            root: &root,
            data: &data,
            user: 1,
            events: &events,
        };
        let response = if mode == "yield" { "present" } else { mode };
        let mut worker = crate::ipc::tests::open(&format!("batchReview:{response}")).unwrap();
        assert!(
            batch
                .run_scoped(&mut worker, 1, disk::test_guard, true, || (true, false))
                .unwrap()
                .is_none()
        );
        let phase = std::cell::Cell::new(0);
        batch
            .run_scoped(&mut worker, 1, disk::test_guard, true, || {
                phase.set(phase.get() + 1);
                (mode != "yield" || phase.get() == 1, true)
            })
            .unwrap()
            .unwrap();
        let (state, reason): (String, Option<String>) = db
            .call(|c| {
                Ok(c.query_row(
                    "SELECT state,reason FROM tasks WHERE origin='subscription'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!(state, expected, "{mode}: {reason:?}");
        let permission: String = db
            .call(|c| {
                Ok(c.query_row(
                    "SELECT permission FROM tracked_groups WHERE peer=-10",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(
            permission,
            if mode == "channel_private" {
                "lost"
            } else {
                "allowed"
            },
            "{mode}"
        );
        assert_eq!(
            reason.as_deref() == Some(remote::DELETED),
            mode == "deleted"
        );
        assert_eq!(db.cooling(1).unwrap(), mode == "flood_wait");
        assert_eq!(
            db.quota(1, None).unwrap()["today"],
            if expected == "completed" { 3 } else { 0 },
            "{mode}"
        );
        assert_eq!(std::fs::read(path).unwrap(), b"222");
        assert_eq!(subscriptions::stage(&db, 1, raw.clone()).unwrap(), 0);
        if mode != "yield" {
            assert!(db.claim_scoped(1, raw, true).unwrap().is_none());
        }
    }
}
