use super::*;

const VIDEO: &str = "中文旅行 ＳＫＹ%_01.mp4";
const DATE: i64 = 1_750_000_000;

fn ingest(db: &Store, peer: i64, title: &str, mut items: Vec<Value>) {
    let chat = json!({"id":peer.to_string(),"kind":"group","title":title,"protected":false});
    for item in &mut items {
        item["chat"] = chat.clone();
    }
    db.call(move |c| {
        c.execute(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,?,?,0)",
            params![peer, chat.to_string()],
        )?;
        Ok(())
    })
    .unwrap();
    let t = db.catalog_ticket(1, peer).unwrap();
    let (page, rows) =
        crate::links::intake::scanned_page(t, json!({"items":items,"next_cursor":null}), None)
            .unwrap()
            .unwrap();
    db.catalog_commit_preview(t, page, rows).unwrap();
}

fn video(name: &str, day: i64) -> Value {
    json!({"id":1,"date":DATE+day*86400,"protected":false,"text":"旅途随拍",
           "media":{"id":"document:800","kind":"video","mime":"video/mp4","name":name,
                    "size":84000000,"duration":130,"width":1920,"height":1080}})
}

fn trio(db: &Store) {
    let mut clip = video(VIDEO, 3);
    clip["text"] = json!("");
    clip["id"] = json!(6);
    clip["group_id"] = json!("-5000000000000000001");
    clip["media"]["variants"] = json!([{"media_id":"document:801","size":44000000,
                                       "mime":"video/mp4","width":1280,"height":720}]);
    let mut album = vec![clip];
    for id in (1..=5).rev() {
        let name = if id == 1 {
            "日落.jpg".to_string()
        } else {
            format!("海岸{id}.jpg")
        };
        album.push(
            json!({"id":id,"group_id":"-5000000000000000001","date":DATE+3*86400-6+id,
            "protected":false,"text":if id == 1 {"中文游记 · 傍晚的海边"} else {""},
            "media":{"id":format!("photo:{id}"),"kind":"photo","mime":"image/jpeg",
                     "width":1280,"height":800,"size":200000,"name":name}}),
        );
    }
    ingest(db, -11, "城市影像", album);
    ingest(db, -12, "旅途放映室", vec![video("clip.mp4", 2)]);
    ingest(db, -13, "海边散步", vec![video("forwarded.mp4", 1)]);
}

fn messages(db: &Store, root: &str, mut query: Value) -> Value {
    query["messages"] = json!(true);
    run(db, root, query)
}

#[test]
fn export_message_search_fixture() {
    let (_tmp, db, root) = fixture();
    trio(&db);
    let page = messages(&db, &root, json!({"text":"中文"}));
    assert_eq!(page["matched"], 3);
    assert_eq!(page["counts"]["media"], 3);
    assert_eq!(page["counts"]["video"], 3);
    assert_eq!(page["counts"]["image"], 1);
    assert_eq!(page["total"], 8);
    assert_eq!(page["complete"], true);
    assert_eq!(page["rows"], json!([]));
    let posts = page["posts"].as_array().unwrap();
    assert_eq!(posts.len(), 3);
    let album = posts[0]["rows"].as_array().unwrap();
    assert_eq!(album.len(), 6);
    for (i, row) in album.iter().enumerate() {
        assert_eq!(row["message_id"], i + 1);
        assert_eq!(row["kind"], if i == 5 { "video" } else { "photo" });
        assert_eq!(row["captionHit"], i == 0);
        assert_eq!(row["nameHit"], i == 5);
        assert_eq!(row["referenceHit"], false);
        assert!(row.get("matchedName").is_none());
        assert!(row["downloadBlocked"].is_null());
    }
    for post in &posts[1..] {
        let row = &post["rows"][0];
        assert_eq!(row["media_id"], album[5]["media_id"]);
        assert_eq!(row["referenceHit"], true);
        assert_eq!(row["nameHit"], false);
        assert_eq!(row["matchedName"], VIDEO);
        assert_ne!(row["name"], VIDEO);
        assert_eq!(row["captionHit"], false);
    }
    assert_eq!(db.task_count(1).unwrap(), 0);
    if let Some(path) = std::env::var_os("TGD_SEARCH_FIXTURE_OUT") {
        let path = std::path::PathBuf::from(path);
        let dest = path.with_file_name("fixture.db");
        if !dest.try_exists().unwrap() {
            db.call(move |c| {
                c.execute("VACUUM INTO ?", [dest.to_str().unwrap()])?;
                Ok(())
            })
            .unwrap();
        }
        std::fs::write(
            path,
            serde_json::to_vec_pretty(&json!({"text":"中文","page":page})).unwrap(),
        )
        .unwrap();
    }
}

#[test]
fn caption_scope_literal_terms_and_same_member_filters() {
    let (_tmp, db, root) = fixture();
    trio(&db);
    for (query, n) in [
        (json!({"text":"中文","captionOnly":true}), 1),
        (json!({"text":"文","filenameOnly":true}), 3),
        (json!({"text":"游记"}), 1),
        (json!({"text":"傍晚","filenameOnly":true}), 0),
        (json!({"text":"skY％＿"}), 3),
        (json!({"text":"%_"}), 3),
        (json!({"text":"%__"}), 0),
        (json!({"text":"城市影像"}), 0),
        (json!({"text":"中文","peer":"-12"}), 0),
        (json!({"text":"日落 旅行","filenameOnly":true}), 1),
        (json!({"text":"海岸4　傍晚 sKy"}), 1),
        (json!({"text":"旅行 随拍"}), 0),
        (json!({"text":"日落","category":"video"}), 0),
        (json!({"text":"日落","minBytes":300000}), 0),
        (
            json!({"text":"游记","category":"video","maxBytes":300000}),
            0,
        ),
        (json!({"text":"游记","category":"image","minEdge":1000}), 0),
        (
            json!({"text":"游记","category":"video","to":DATE+3*86400-1}),
            0,
        ),
        (json!({"text":"中文","to":DATE+2*86400}), 2),
        (
            json!({"text":"中文","filenameOnly":true,"category":"image"}),
            0,
        ),
        (json!({"text":"游记","blockedMedia":["photo:1"]}), 0),
        (json!({"text":"旅行","blockedMedia":["document:801"]}), 0),
        (json!({"text":"旅行","blockedMedia":["document:800"]}), 0),
    ] {
        assert_eq!(messages(&db, &root, query.clone())["matched"], n, "{query}");
    }
    let q = json!({"text":"游记","category":"video","minBytes":300000,"minEdge":1080,
                   "from":DATE+3*86400,"to":DATE+3*86400,"blockedMedia":["photo:3"]});
    let p = messages(&db, &root, q);
    assert_eq!(p["matched"], 1);
    assert_eq!(p["posts"][0]["rows"].as_array().unwrap().len(), 5);
    assert!(!p.to_string().contains("photo:3"));
    assert_eq!(p["counts"]["image"], 0);
}

#[test]
fn resource_preview_never_removes_download_or_source_guards() {
    let (_tmp, db, root) = fixture();
    trio(&db);
    let flat = || {
        run(
            &db,
            &root,
            json!({"category":"video","includeRemoved":true}),
        )
    };
    let page = flat();
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(
        rows.iter()
            .all(|r| r["previewAllowed"] == true && r["downloadBlocked"].is_string())
    );
    db.call(|c| {
        c.execute_batch("UPDATE tracked_groups SET dialog=json_set(dialog,'$.protected',json('true')) WHERE peer=-11")?;
        Ok(())
    }).unwrap();
    assert_eq!(flat()["rows"][0]["previewAllowed"], false);
    db.call(|c| {
        c.execute_batch("UPDATE tracked_groups SET removed_at=1 WHERE peer=-11;
            UPDATE tracked_groups SET permission='restricted' WHERE peer=-12;
            UPDATE catalog_display SET metadata=json_set(metadata,'$.downloadBlocked','keep')
            WHERE resource IN (SELECT i.id FROM catalog_items i JOIN catalog_groups g ON g.id=i.scope WHERE g.peer=-13)")?;
        Ok(())
    }).unwrap();
    let page = flat();
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(
        rows.iter()
            .all(|r| r["previewAllowed"] == false && r["downloadBlocked"].is_string())
    );
    assert_eq!(db.task_count(1).unwrap(), 0);
}

#[test]
fn scope_permissions_remote_edits_and_download_guards() {
    let (_tmp, db, root) = fixture();
    trio(&db);
    let query = json!({"text":"sky","includeRemoved":true});
    for change in [
        "UPDATE tracked_groups SET dialog=json_set(dialog,'$.protected',json('true')) WHERE peer=-11",
        "UPDATE tracked_groups SET dialog=json_set(dialog,'$.protected',json('false')),removed_at=1 WHERE peer=-11",
        "UPDATE tracked_groups SET removed_at=NULL,permission='restricted' WHERE peer=-11",
        "UPDATE tracked_groups SET permission='unknown' WHERE peer=-11",
        "UPDATE tracked_groups SET permission='allowed'; UPDATE catalog_items SET remote='denied' WHERE message=6",
        "UPDATE catalog_items SET remote='unknown' WHERE message=6",
        "UPDATE catalog_items SET remote='deleted' WHERE message=6",
        "UPDATE catalog_items SET remote='replaced',current_version='replacement' WHERE message=6",
    ] {
        db.call(move |c| {
            c.execute_batch(change)?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            messages(&db, &root, query.clone())["matched"],
            0,
            "{change}"
        );
    }
    db.call(move |c| {
        c.execute_batch("UPDATE catalog_items SET current_version='document:800' WHERE message=6;
            UPDATE catalog_display SET metadata=json_set(metadata,'$.name','new.mp4','$.downloadBlocked','keep')
            WHERE version='document:800' AND resource IN (SELECT id FROM catalog_items WHERE message=6)")?;
        Ok(())
    }).unwrap();
    assert_eq!(messages(&db, &root, query)["matched"], 0);
    let p = messages(&db, &root, json!({"text":"new"}));
    assert_eq!(p["matched"], 3);
    assert_eq!(p["posts"][0]["rows"][5]["downloadBlocked"], "keep");
    db.call(move |c| {
        let q = || Query {
            messages: true,
            ..Default::default()
        };
        assert!(search(c, 1, "wrong", q()).is_err());
        assert!(search(c, 2, &root, q()).is_err());
        Ok(())
    })
    .unwrap();
}

#[test]
fn whole_posts_keyset_repeated_dates_and_invalid_albums() {
    let (tmp, db, root) = fixture();
    trio(&db);
    let mut items = Vec::new();
    for n in (1..=25).rev() {
        let mut item = video("daily.mp4", 0);
        item["id"] = json!(n);
        item["group_id"] = match n {
            1 => json!("-5000000000000000001"), // Same valid album ID as another group.
            2 | 3 => json!(""),
            4 | 5 => json!("0"),
            6 | 7 => json!("not-an-id"),
            8 | 9 => json!("999999999999999999999"),
            10 | 11 => json!("  "),
            _ => Value::Null,
        };
        items.push(item);
    }
    ingest(&db, -14, "每日发布", items);
    let first = messages(&db, &root, json!({}));
    assert_eq!(first["matched"], 28);
    assert_eq!(first["posts"].as_array().unwrap().len(), 24);
    assert_eq!(first["posts"][0]["rows"].as_array().unwrap().len(), 6);
    assert_eq!(first["posts"][0]["published"], DATE + 3 * 86400);
    let last = messages(&db, &root, json!({"after":first["after"]}));
    assert_eq!(last["posts"].as_array().unwrap().len(), 4);
    assert_eq!(last["counts"], first["counts"]);
    assert!(last["after"].is_null());
    let mut keys = std::collections::HashSet::new();
    for page in [&first, &last] {
        for post in page["posts"].as_array().unwrap() {
            assert!(keys.insert(post["key"].as_str().unwrap()));
        }
    }
    let old = messages(&db, &root, json!({"sort":"oldest","limit":1}));
    assert_eq!(old["posts"][0]["published"], DATE);
    let one = messages(&db, &root, json!({"limit":1,"text":"游记"}));
    assert_eq!(one["posts"][0]["rows"].as_array().unwrap().len(), 6);
    assert!(one["after"].is_null());
    db.catalog_select_root(1, tmp.path()).unwrap();
    db.call(move |c| {
        let q = serde_json::from_value(json!({"messages":true,"after":first["after"]})).unwrap();
        assert!(matches!(search(c, 1, &root, q), Err(Error::StalePage)));
        Ok(())
    })
    .unwrap();
}

#[test]
fn current_version_receipts_status_and_favorite_variant() {
    let (_tmp, db, root) = fixture();
    trio(&db);
    db.call(|c| {
        c.execute(
            "INSERT INTO catalog_files(resource,version,source,root,relative,digest)
                   SELECT i.id,i.current_version,'document:801',r.root,'sample.mp4','sample'
                   FROM catalog_items i JOIN catalog_roots r ON r.account=1 WHERE message=6",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let p = messages(&db, &root, json!({"status":"downloaded","text":"游记"}));
    assert_eq!(p["matched"], 1);
    assert_eq!(p["counts"]["image"], 0);
    let rows = &p["posts"][0]["rows"];
    assert_eq!(rows[5]["catalog"]["sources"], json!(["document:801"]));
    assert_eq!(rows[5]["catalog"]["local"], "available");
    assert_eq!(rows[0]["catalog"]["local"], "none");
    let favorite = json!({"status":"favorite","favoriteKeys":[["-11",6,"document:801"]],
                          "blockedMedia":["photo:4"],"text":"旅行"});
    let p = messages(&db, &root, favorite);
    assert_eq!(p["matched"], 1);
    assert_eq!(p["posts"][0]["rows"].as_array().unwrap().len(), 5);
    db.call(|c| {
        c.execute("UPDATE catalog_files SET missing=1", [])?;
        Ok(())
    })
    .unwrap();
    let p = messages(&db, &root, json!({"status":"missing"}));
    assert_eq!(p["matched"], 1);
    assert_eq!(p["posts"][0]["rows"][5]["catalog"]["local"], "missing");
    assert_eq!(
        messages(&db, &root, json!({"status":"downloaded"}))["matched"],
        0
    );
    assert_eq!(db.task_count(1).unwrap(), 0);
}

#[test]
fn message_reader_does_not_wait_for_download_writer_or_accept_revoked_scope() {
    let (tmp, db, root) = fixture();
    trio(&db);
    let canonical = root.clone();
    let expected = db
        .call(move |c| super::super::messages::snapshot(c, 1, &canonical))
        .unwrap();
    let file = tmp.path().join("db");
    let read = || {
        super::super::messages::read_snapshot(
            &file,
            1,
            &root,
            &expected,
            serde_json::from_value(json!({"messages":true,"text":"中文"})).unwrap(),
        )
    };
    let writer = Connection::open(&file).unwrap();
    writer
        .execute_batch("UPDATE catalog_groups SET revision=revision+1")
        .unwrap();
    assert_eq!(
        read().unwrap()["matched"],
        3,
        "background sync is not a scope change"
    );
    writer
        .execute_batch(
            "BEGIN IMMEDIATE; UPDATE tracked_groups SET permission='lost' WHERE peer=-11",
        )
        .unwrap();
    assert_eq!(read().unwrap()["matched"], 3);
    writer.execute_batch("COMMIT").unwrap();
    assert!(matches!(read(), Err(Error::StalePage)));
    assert_eq!(db.task_count(1).unwrap(), 0);
}
