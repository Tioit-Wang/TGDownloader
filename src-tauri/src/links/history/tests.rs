use super::*;
fn msg(id: i32) -> Value {
    json!({"id":id,"date":id*10,"chat":{"id":"-10","protected":false},"protected":false,"media":{"kind":"photo","mime":"image/jpeg","size":3,"id":"photo:77"}})
}
fn page(ids: &[i32], next: Option<i32>) -> Value {
    json!({"items":ids.iter().copied().map(msg).collect::<Vec<_>>(),"next_cursor":next})
}
#[test]
fn sparse_bidirectional_bounds_and_stale_cursor() {
    let f = Filter::all();
    let p = Progress::default();
    for asc in [true, false] {
        let r =
            Range::parse(&json!({"mode":"messages","ascending":asc,"start":5,"end":10})).unwrap();
        let data = if asc {
            page(&[5, 9, 10], None)
        } else {
            page(&[10, 9, 5, 4], Some(4))
        };
        let result = r.page("-10", p, data.clone(), &f).unwrap();
        assert_eq!(result.rows.len(), 3);
        assert!(result.next.is_none());
        assert!(r.page("-11", p, data, &f).is_err());
        let p = Progress { cursor: 7, ..p };
        assert!(r.page("-10", p, page(&[], Some(7)), &f).is_err());
    }
    assert!(Range::parse(&json!({"mode":"all","ascending":true})).is_err());
}
#[test]
fn dates_inclusive_and_recent_counts_non_media() {
    let f = Filter::all();
    let p = Progress::default();
    let r = Range::parse(&json!({"mode":"dates","ascending":true,"start":20,"end":30})).unwrap();
    let result = r.page("-10", p, page(&[1, 2, 3, 4], Some(5)), &f).unwrap();
    assert_eq!(result.rows.len(), 2);
    assert_eq!(result.skipped.len(), 2);
    let r = Range::parse(&json!({"mode":"recent","ascending":false,"count":34})).unwrap();
    let p = Progress {
        cursor: 10,
        seen: 32,
        ..p
    };
    assert_eq!(r.request("-10", p)["page"]["limit"], 2);
    let mut data = page(&[9, 7], Some(7));
    data["items"][0]["media"] = Value::Null;
    let result = r.page("-10", p, data, &f).unwrap();
    assert_eq!(result.rows.len(), 1);
    assert_eq!(result.skipped.len(), 1);
    assert!(result.next.is_none());
}
#[test]
fn cancel_latches_until_guard_dropped() {
    STATE.compare_exchange(0, 1, SeqCst, SeqCst).unwrap();
    let guard = Guard;
    assert!(cancel_scan());
    assert!(!cancel_scan());
    assert_eq!(STATE.load(SeqCst), 2);
    drop(guard);
    assert_eq!(STATE.load(SeqCst), 0);
}

#[test]
fn incremental_resume_and_retry_without_rescan() {
    use crate::storage::{
        Store,
        queue::{Control, Stop},
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let db = Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let s = Stream {
        account: 1,
        peer: -10,
        scope: "manual".into(),
        incremental: true,
    };
    let history = Stream {
        incremental: false,
        ..s.clone()
    };
    let r = Range::parse(&json!({"mode":"incremental","ascending":true})).unwrap();
    let f = Filter::all();
    let p = Progress::default();
    let (base, stop) = r.increment("-10", p, page(&[15], Some(15)), &f).unwrap();
    assert!(stop);
    let (p, n) = db
        .save_scan(s.clone(), "root".into(), p, base.unwrap())
        .unwrap();
    assert_eq!((p.cursor, n), (16, 0));
    assert!(
        r.increment("-10", p, page(&[], None), &f)
            .unwrap()
            .0
            .is_none()
    );
    let denied = Page {
        next: None,
        rows: vec![],
        skipped: vec![(0, "无权限".into())],
    };
    let (p, _) = db.save_scan(s.clone(), "root".into(), p, denied).unwrap();
    assert!(!p.done);
    assert_eq!(r.request("-10", p)["page"]["cursor"], 16);
    let mut batch = page(&[16, 28], Some(29));
    batch["items"][1]["expiring"] = json!(true);
    let (rows, stop) = r.increment("-10", p, batch, &f).unwrap();
    assert!(!stop);
    let mut invalid = rows.unwrap();
    invalid.next = Some(15);
    assert!(db.save_scan(s.clone(), "root".into(), p, invalid).is_err());
    assert_eq!(db.task_count(1).unwrap(), 0);
    let mut batch = page(&[16, 28], Some(29));
    batch["items"][1]["expiring"] = json!(true);
    let rows = r.increment("-10", p, batch, &f).unwrap().0.unwrap();
    let (p, n) = db.save_scan(s.clone(), "root".into(), p, rows).unwrap();
    assert_eq!((p.cursor, n, p.seen), (29, 1, 2));
    let job = db.claim_next(1, "root".into()).unwrap().unwrap();
    let id = job.id;
    assert!(db.stop_job(job, Stop::Failed("断网".into())).unwrap());
    drop(db);
    let db = Store::open(&path).unwrap();
    assert_eq!(db.scan_progress(s.clone()).unwrap(), p);
    assert_eq!(db.scan_progress(history).unwrap(), Progress::default());
    assert!(db.control(1, id, Control::Retry).unwrap());
    assert_eq!(db.claim_next(1, "root".into()).unwrap().unwrap().id, id);
    assert!(r.increment("-10", p, page(&[28], None), &f).is_err());
    let (rows, stop) = r.increment("-10", p, page(&[45], None), &f).unwrap();
    assert!(stop);
    let (p, n) = db.save_scan(s, "root".into(), p, rows.unwrap()).unwrap();
    assert_eq!((p.cursor, p.done, n), (46, false, 1));
}

#[test]
fn incremental_baseline_never_imports_history() {
    let r = Range::parse(&json!({"mode":"incremental","ascending":true})).unwrap();
    let f = Filter::all();
    let p = Progress::default();
    assert_eq!(baseline_request("-10")["page"]["limit"], 1);
    assert_eq!(
        r.increment("-10", p, page(&[], None), &f)
            .unwrap()
            .0
            .unwrap()
            .next,
        Some(1)
    );
    assert!(r.increment("-10", p, page(&[], Some(4)), &f).is_err());
    assert!(r.increment("-11", p, page(&[9], None), &f).is_err());
    assert!(r.increment("-10", p, page(&[9, 8], None), &f).is_err());
}

#[test]
fn first_sync_presets_survive_restart_and_include_edges() {
    use crate::storage::Store;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let now = 1_750_000_000;
    for (mode, days) in [("week", 7), ("month", 30)] {
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        let stream = Stream {
            account: 1,
            peer: -10,
            scope: mode.into(),
            incremental: false,
        };
        let opts = json!({"mode":mode,"ascending":false});
        let base = Range::parse(&opts).unwrap();
        let first = base.anchored(&opts, &db, &stream, now).unwrap();
        assert_eq!((first.from, first.to), (now - days * 86400, now));
        drop(db);
        let db = Store::open(&path).unwrap();
        let resumed = base.anchored(&opts, &db, &stream, now + 86400).unwrap();
        assert_eq!((first.from, first.to), (resumed.from, resumed.to));
        let other = Stream {
            peer: -11,
            ..stream
        };
        assert_eq!(
            base.anchored(&opts, &db, &other, now + 1).unwrap().to,
            now + 1
        );
        let mut data = page(&[9, 8, 7, 6], None);
        for (i, date) in [first.to + 1, first.to, first.from, first.from - 1]
            .into_iter()
            .enumerate()
        {
            data["items"][i]["date"] = json!(date);
        }
        let result = resumed
            .page("-10", Progress::default(), data, &Filter::all())
            .unwrap();
        assert_eq!(result.rows.len(), 2);
        assert_eq!(
            result.skipped.iter().map(|s| s.0).collect::<Vec<_>>(),
            [9, 6]
        );
    }
}

#[test]
fn first_sync_page_limit_resets_for_next_round() {
    for start in [0, 10, 101] {
        let end = (start..).find(|&n| !within_budget(start, n)).unwrap();
        assert_eq!(end, start + 10);
        assert!(within_budget(end, end));
    }
    assert!(Range::parse(&json!({"mode":"all","ascending":false,"confirmAll":true})).is_ok());
    assert!(Range::parse(&json!({"mode":"week","ascending":true})).is_err());
}

#[test]
fn replay_edits_deletions_permissions_and_duplicates() {
    let tmp = tempfile::tempdir().unwrap();
    let db = crate::storage::Store::open(&tmp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let r =
        Range::parse(&json!({"mode":"messages","ascending":true,"start":8,"end":10,"replay":true}))
            .unwrap();
    let filter = Filter::all();
    let mut batch = json!([msg(8), null, msg(10)]);
    batch[2]["expiring"] = json!(true);
    let submit = |data: Value, scope: &str| {
        let stream = Stream {
            account: 1,
            peer: -10,
            scope: scope.into(),
            incremental: false,
        };
        let page = r.replay("-10", data, &filter).unwrap();
        assert_eq!(page.skipped[0], (9, "消息已删除或不可见".into()));
        db.save_scan(stream, "root".into(), Progress::default(), page)
            .unwrap()
            .1
    };
    assert_eq!(submit(batch.clone(), "a"), 1);
    assert_eq!(submit(batch.clone(), "b"), 0);
    batch[0]["media"]["id"] = json!("photo:98");
    batch[2]["expiring"] = json!(false);
    assert_eq!(submit(batch.clone(), "c"), 2);
    assert_eq!(db.task_count(1).unwrap(), 3);
    assert!(r.replay("-11", batch, &filter).is_err());
    assert!(r.replay("-10", json!([msg(8), msg(10)]), &filter).is_err());
    assert!(
        r.replay("-10", json!([msg(8), msg(8), msg(10)]), &filter)
            .is_err()
    );
}

#[test]
fn ambiguous_legacy_protection_never_advances_coverage() {
    let first = Candidate::new(None).unwrap();
    let mut data = page(&[3, 2], Some(2));
    data["items"][1]["protected"] = json!(true);
    let filter = Filter::browsing();
    assert_eq!(
        first.page("-10", data.clone(), &filter).err(),
        Some(EXPIRY_UNKNOWN)
    );
    data["items"][1]["expiring"] = json!(false);
    assert_eq!(first.page("-10", data, &filter).unwrap().rows.len(), 2);
}

#[test]
fn candidate_preview_is_bounded_and_read_only() {
    let filter = Filter::all();
    assert!(Candidate::new(Some(0)).is_err());
    assert!(Candidate::new(Some(-1)).is_err());
    let first = Candidate::new(None).unwrap();
    let request = first.request("-10");
    assert_eq!(request["method"], "history");
    assert_eq!(request["peer"], "-10");
    assert_eq!(request["page"]["cursor"], 0);
    assert_eq!(request["page"]["ascending"], false);
    assert_eq!(request["page"]["limit"], 32);
    let full = json!({"items":(32..=64).rev().map(msg).collect::<Vec<_>>(),"next_cursor":null});
    assert!(first.page("-10", full, &filter).is_err());
    let data = json!({"items":(33..=64).rev().map(msg).collect::<Vec<_>>(),"next_cursor":32});
    let page = first.page("-10", data, &filter).unwrap();
    assert_eq!(page.rows.len(), 32);
    assert!(page.skipped.is_empty());
    assert_eq!(page.next, Some(32));
    let second = Candidate::new(Some(50)).unwrap();
    assert_eq!(second.request("-10")["page"]["cursor"], 50);
    let data = json!({"items":[msg(49),msg(40)],"next_cursor":40});
    let page = second.page("-10", data, &filter).unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.next, Some(40));
    let stale = json!({"items":[msg(50)],"next_cursor":null});
    assert!(second.page("-10", stale, &filter).is_err());
    let last = json!({"items":[msg(1)],"next_cursor":1});
    assert_eq!(second.page("-10", last, &filter).unwrap().next, None);
}

#[test]
fn scan_quality_filters_selected_document_before_counting() {
    let options = json!({"mode":"messages","ascending":true,"start":5,"end":10,
        "formats":["mp4"],"minBytes":0,"maxBytes":250,"layout":"{group}/{file}","downloadQuality":"best"});
    let mut m = msg(5);
    m["media"] = json!({"kind":"video","mime":"video/mp4","id":"document:8","size":700,
        "variants":[{"media_id":"document:7","size":200,"width":720,"height":1280,"mime":"video/mp4"},
            {"media_id":"document:9","size":240,"width":1080,"height":1920,"mime":"video/webm"}]});
    let data = json!({"items":[m],"next_cursor":null});
    let page = Range::parse(&options)
        .unwrap()
        .page(
            "-10",
            Progress::default(),
            data,
            &media_filter(&options).unwrap(),
        )
        .unwrap();
    assert_eq!(page.rows[0]["media_id"], "document:7");
    assert_eq!(page.rows[0]["size"], 200);
}

#[test]
fn legacy_scan_filters_before_connect_and_stops_between_pages() {
    use crate::{ipc::tests::open, storage::Store};
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("scan.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.call(|c| {
        c.execute_batch(
            "INSERT INTO tracked_groups(account,peer,dialog,permission,removed_at,sort_key) VALUES
            (1,-7,'{}','allowed',NULL,1),(1,-8,'{}','lost',NULL,2),
            (1,-9,'{}','restricted',NULL,3),(1,-10,'{}','allowed',123,4)",
        )?;
        Ok(())
    })
    .unwrap();
    let peers = || ["-7", "-8", "-9", "-10"].map(str::to_owned).to_vec();
    assert_eq!(scan_targets(&db, 1, peers()).unwrap(), ["-7"]);
    let mut blocked = open("counts-ok").unwrap();
    assert!(super::super::access::scan_groups(&mut blocked, &db, 1, &peers()[1..]).is_err());
    for peer in ["-8", "-9", "-10"] {
        for req in [
            baseline_request(peer),
            json!({"method":"messages","peer":peer,"ids":[1]}),
        ] {
            assert!(scan_page(&mut blocked, &db, 1, peer, req).is_err());
        }
    }
    assert_eq!(
        query(&mut blocked, json!({"method":"status"})).unwrap()["requests"],
        0
    );
    let mut flood = open("flood").unwrap();
    assert!(scan_page(&mut flood, &db, 1, "-7", baseline_request("-7")).is_err());
    assert!(db.cooling(1).unwrap());
    assert!(scan_targets(&db, 1, peers()).is_err());
    assert!(scan_page(&mut blocked, &db, 1, "-7", baseline_request("-7")).is_err());
    assert_eq!(
        query(&mut blocked, json!({"method":"status"})).unwrap()["requests"],
        0
    );
    println!(
        "FIXTURE legacy scan targets=4 eligible=1 lost/restricted/removed dialogs+history+replay=0 flood persisted=1 next page=0"
    );
}
