use super::*;

fn fixture() -> (tempfile::TempDir, Store, String) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::open(&tmp.path().join("db")).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    store.catalog_select_root(1, tmp.path()).unwrap();
    store
        .call(|db| {
            db.execute(
                "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-1,'{}',0)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    store.catalog_ticket(1, -1).unwrap();
    let root = tmp
        .path()
        .canonicalize()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    (tmp, store, root)
}

fn rows(store: &Store, lo: i32, hi: i32) {
    store.call(move |db| {
        for message in lo..=hi {
            db.execute("INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote) SELECT id,?,0,?,'video','fixture','-1','v','normal' FROM catalog_groups", params![message,message * 10])?;
        }
        Ok(())
    }).unwrap();
}

fn request(store: &Store, root: &str, input: Value) -> Result<Value> {
    let root = root.to_owned();
    store.call(move |db| resolve(db, 1, &root, "-1", input))
}

#[test]
fn locate_seeks_exact_slot_with_context_without_mutating_the_saved_position() {
    let (_tmp, db, root) = fixture();
    rows(&db, 1, 500);
    db.call(|c| {
        c.execute_batch("UPDATE catalog_items SET published=100;
            INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote)
            SELECT id,250,1,100,'image','other item','-1','v','normal' FROM catalog_groups")?;
        Ok(())
    }).unwrap();
    let seek = |message, item, category| {
        request(
            &db,
            &root,
            json!({"op":"locate",
        "key":{"message":message,"item":item},"query":{"category":category}}),
        )
    };
    let hit = seek(250, 0, "all").unwrap();
    assert_eq!(
        hit["target"],
        json!({"message":250,"item":0,"published":100})
    );
    assert_eq!(hit["exact"], true);
    assert_eq!(hit["needsFetch"], false);
    let ticket = db.catalog_ticket(1, -1).unwrap();
    let page = db
        .filtered_feed(
            ticket,
            serde_json::from_value(json!({"category":"all","after":hit["after"]})).unwrap(),
        )
        .unwrap();
    assert_eq!(page["rows"][60]["message_id"], 250);
    assert_eq!(page["rows"][59]["message_id"], 251);
    assert_eq!(page["rows"][61]["message_id"], 249);
    assert_eq!(seek(250, 1, "all").unwrap()["target"]["item"], 1);
    for missing in [
        seek(250, 1, "video"),
        seek(42, 9, "all"),
        seek(800, 0, "all"),
    ] {
        let missing = missing.unwrap();
        assert!(missing["target"].is_null() && missing["after"].is_null());
    }
    assert!(seek(0, 0, "all").is_err());
    assert!(seek(1, -1, "all").is_err());
    assert!(request(&db, &root, json!({"op":"restore"})).unwrap()["target"].is_null());
}

#[test]
fn reopen_offset_new_count_and_nearest_visible() {
    let (tmp, store, root) = fixture();
    rows(&store, 1, 100);
    let restore = json!({"op":"restore"});
    let first = request(&store, &root, restore.clone()).unwrap();
    assert!(first["target"].is_null());
    let save = json!({"op":"save","message":10,"item":0,"published":100,"seen":100,"offset":36,"fence":first["fence"]});
    request(&store, &root, save.clone()).unwrap();
    drop(store);
    let store = Store::open(&tmp.path().join("db")).unwrap();
    rows(&store, 101, 102);
    let result = request(&store, &root, restore.clone()).unwrap();
    assert_eq!(result["target"]["message"], 10);
    assert_eq!(result["offset"], 36.0);
    assert_eq!(result["newCount"], 2);
    assert_eq!(result["index"], 92);
    assert_eq!(result["feedAfter"]["key"]["message"], 23);
    assert_eq!(result["after"]["rank"], 230);
    store
        .call(|db| {
            db.execute(
                "UPDATE catalog_items SET remote='deleted' WHERE message IN (9,10)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let fallback = request(&store, &root, restore).unwrap();
    assert_eq!(fallback["target"]["message"], 11);
    assert_eq!(fallback["exact"], false);
    store.catalog_select_root(1, tmp.path()).unwrap();
    assert!(request(&store, &root, save).is_err());
    println!("FIXTURE A1 reopen target=10 idx=92 offset=36 new=2 fallback=11 stale save rejected");
}

#[test]
fn date_seek_preserves_gaps_and_rejects_stale_grants() {
    let (_tmp, store, root) = fixture();
    let (generation, revision, _) = store.browse_scope(1, -1, None, false).unwrap();
    let mut ticket = store.catalog_ticket(1, -1).unwrap();
    let batch = |lo, hi| Page {
        account: 1,
        peer: -1,
        cursor: None,
        scanned: Span { lo, hi },
        resources: vec![],
    };
    ticket = store.catalog_commit(ticket, batch(900, 1000)).unwrap();
    rows(&store, 900, 901);
    let date = |from| request(&store, &root, json!({"op":"date","from":from,"to":from})).unwrap();
    assert_eq!(date(1050)["needsFetch"], true);
    for lo in [500, 100] {
        let page = batch(lo, lo + 9);
        assert!(store.catalog_commit(ticket, page.clone()).is_err());
        assert!(
            store
                .catalog_commit_nearby(
                    ticket,
                    page.clone(),
                    vec![],
                    (generation + 1, revision, None)
                )
                .is_err()
        );
        ticket = store
            .catalog_commit_nearby(ticket, page, vec![], (generation, revision, None))
            .unwrap();
        rows(&store, lo, lo + 9);
    }
    assert_eq!(date(1050)["needsFetch"], false);
    assert_eq!(date(1055)["needsFetch"], false);
    assert_eq!(date(2000)["needsFetch"], true);
    let hidden = |from, to| {
        request(
            &store,
            &root,
            json!({"op":"date","from":from,"to":to,
            "query":{"category":"video","status":"missing","minBytes":512,"maxBytes":512}}),
        )
        .unwrap()
    };
    let partial = hidden(1050, 2000);
    assert_eq!(partial["matched"], 0);
    assert!(partial["target"].is_null());
    assert_eq!(partial["needsFetch"], true); // invisible hit, gap within range
    assert_eq!(hidden(1040, 1060)["needsFetch"], false); // same interval brackets it
    assert_eq!(
        request(&store, &root, json!({"op":"date","from":1050,"to":2000})).unwrap()["needsFetch"],
        false
    );
    let progress = store.catalog_progress(ticket).unwrap();
    assert_eq!(
        progress.gaps,
        vec![Span { lo: 510, hi: 899 }, Span { lo: 110, hi: 499 }]
    );
    assert_eq!(progress.next, Some(899));
    println!(
        "FIXTURE A2 before=900..1000 after={:?} gaps={:?} next=899",
        progress.covered, progress.gaps
    );
}

#[test]
fn eight_statuses_combined_with_size_date_category_and_keyset() {
    let (_tmp, store, root) = fixture();
    rows(&store, 1, 11);
    store.call(|db| {
        db.execute_batch("UPDATE catalog_items SET kind='image' WHERE message=9;
          UPDATE catalog_items SET remote='denied' WHERE message=8;
          INSERT INTO catalog_versions(resource,version) SELECT id,'v' FROM catalog_items;
          INSERT INTO catalog_sources SELECT id,'v','document:'||message,'source' FROM catalog_items;
          INSERT INTO catalog_display SELECT id,'v',json_object('size',CASE WHEN message=10 THEN 42 ELSE 512 END,'kind','video','media_id','document:'||message) FROM catalog_items;
          INSERT INTO catalog_files SELECT id,'v','document:'||message,root,'sample','digest',message=2 FROM catalog_items CROSS JOIN catalog_roots WHERE message IN (2,3);
          INSERT INTO tasks(account,peer,message,media,bytes,state,root,favorite,dedup_mark) SELECT 1,-1,message,'document:'||message,512,CASE WHEN message=4 THEN 'downloading' ELSE 'failed' END,root,message=5,message=6 FROM catalog_items CROSS JOIN catalog_roots WHERE message IN (4,5,6);")?;
        Ok(())
    }).unwrap();
    let t = store.catalog_ticket(1, -1).unwrap();
    for (status, expected) in [
        ("all", vec![8, 7, 6, 5, 4, 3, 2, 1]),
        ("missing", vec![2]),
        ("undownloaded", vec![8, 7, 6, 5, 1]),
        ("downloaded", vec![3]),
        ("downloading", vec![4]),
        ("favorite", vec![5]),
        ("similar", vec![6]),
        ("unavailable", vec![8]),
    ] {
        let mut q = json!({"peer":"-1","category":"video","from":10,"to":100,"minBytes":512,"maxBytes":512,"limit":2,"status":status});
        let feed = store
            .filtered_feed(t, serde_json::from_value(q.clone()).unwrap())
            .unwrap();
        let ids = |v: &Value| {
            v["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["message_id"].as_i64().unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&feed), expected);
        let mut actual = vec![];
        let mut pages = 0;
        loop {
            let input = serde_json::from_value(q.clone()).unwrap();
            let path = root.clone();
            let page = store
                .call(move |db| search::search(db, 1, &path, input))
                .unwrap();
            assert_eq!(page["matched"], expected.len());
            actual.extend(ids(&page));
            pages += 1;
            if page["after"].is_null() {
                break;
            }
            assert!(pages < 5);
            q["after"] = page["after"].clone();
        }
        assert_eq!(actual, expected);
        println!("FIXTURE A3 {status} ids={actual:?} pages={pages}");
    }
    let remote: search::Query = serde_json::from_value(
        json!({"status":"favorite","favoriteKeys":[["-1",7,"document:7"],["-2",4,"document:4"]]}),
    )
    .unwrap();
    let page = store.filtered_feed(t, remote).unwrap();
    assert_eq!(page["count"], 1);
    assert_eq!(page["rows"][0]["message_id"], 7);
}

#[test]
fn deep_filtered_feed_replacement_backfill_and_empty() {
    let (_tmp, store, root) = fixture();
    rows(&store, 50, 350);
    let restore = json!({"op":"restore","query":{"category":"video"}});
    let first = request(&store, &root, restore.clone()).unwrap();
    let save = json!({"op":"save","message":100,"item":0,"published":1000,"seen":350,"offset":-18.75,"fence":first["fence"]});
    request(&store, &root, save).unwrap();
    rows(&store, 1, 49);
    rows(&store, 351, 353);
    store
        .call(|db| {
            db.execute(
                "UPDATE catalog_items SET current_version='replacement' WHERE message=100",
                [],
            )?;
            db.execute(
                "UPDATE catalog_items SET kind='image' WHERE message=353",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let located = request(&store, &root, restore).unwrap();
    assert_eq!(located["newCount"], 2);
    assert_eq!(located["index"], 252);
    assert_eq!(located["offset"], -18.75);
    let ticket = store.catalog_ticket(1, -1).unwrap();
    let page = |after: &Value| {
        store
            .filtered_feed(
                ticket,
                serde_json::from_value(json!({"category":"video","after":after})).unwrap(),
            )
            .unwrap()
    };
    let deep = page(&located["after"]);
    assert_eq!(deep["rows"][12]["message_id"], 100);
    assert_eq!(deep["rows"][12]["catalog"]["version"], "replacement");
    let first = page(&Value::Null);
    assert_eq!(first["count"], 120);
    let second = page(&first["after"]);
    assert_eq!(second["rows"][0]["message_id"], 232);
    let empty = request(
        &store,
        &root,
        json!({"op":"restore","query":{"category":"audio"}}),
    )
    .unwrap();
    assert_eq!(empty["matched"], 0);
    assert!(empty["target"].is_null());
    println!(
        "FIXTURE A1 index=252 filtered new=2 hidden=1 backfill=49 replacement=100 offset=-18.75 empty=0"
    );
}

#[test]
fn filtered_watermark_rollover_and_invalid_reentry() {
    let (_tmp, store, root) = fixture();
    rows(&store, 1, 249);
    store.call(|db| {
        db.execute_batch("UPDATE catalog_items SET kind='image' WHERE message%2=0;
            INSERT INTO catalog_versions(resource,version) SELECT id,'v' FROM catalog_items;
            INSERT INTO catalog_sources SELECT id,'v','document:'||message,'source' FROM catalog_items;
            INSERT INTO catalog_display SELECT id,'v',json_object('size',512,'kind',kind,'media_id','document:'||message) FROM catalog_items;
            INSERT INTO catalog_files SELECT id,'v','document:'||message,root,'sample','digest',1 FROM catalog_items CROSS JOIN catalog_roots WHERE message<>1;")?;
        Ok(())
    }).unwrap();
    let mut query = json!({"category":"video","status":"missing","from":10,"to":2470,"minBytes":512,"maxBytes":512});
    let resolve = |q: &Value| request(&store, &root, json!({"op":"restore","query":q}));
    let feed = |q: &Value| {
        store
            .filtered_feed(
                store.catalog_ticket(1, -1).unwrap(),
                serde_json::from_value(q.clone()).unwrap(),
            )
            .unwrap()
    };
    let anchor = resolve(&query).unwrap();
    assert_eq!(anchor["matched"], 123);
    let first = feed(&query);
    assert_eq!(first["count"], 120);
    assert_eq!(first["rows"][119]["message_id"], 9);
    query["after"] = first["after"].clone();
    assert!(resolve(&query).is_err());
    let tail = feed(&query);
    assert_eq!(tail["count"], 3);
    assert_eq!(tail["rows"][2]["message_id"], 3);
    assert!(tail["after"].is_null());
    query["after"] = Value::Null;
    query["status"] = json!("undownloaded");
    assert_eq!(resolve(&query).unwrap()["matched"], 1);
    assert_eq!(feed(&query)["rows"][0]["message_id"], 1);
    query["maxBytes"] = json!(511);
    assert!(resolve(&query).is_err());
    println!(
        "A3 filtered feed missing=123 pages=120+3 undownloaded=[1] cursor leakage and inverted range rejected"
    );
}
