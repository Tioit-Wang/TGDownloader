use super::*;

fn fixture() -> (tempfile::TempDir, Store, String) {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, tmp.path()).unwrap();
    let root = tmp
        .path()
        .canonicalize()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    (tmp, db, root)
}
fn seed(db: &Store, peer: i64, removed: bool) -> Ticket {
    db.call(move |conn| {
        conn.execute(
            "INSERT INTO tracked_groups(account,peer,dialog,removed_at,sort_key) VALUES(1,?,?,?,0)",
            params![
                peer,
                json!({"title":format!("source {peer}")}).to_string(),
                removed.then_some(1)
            ],
        )?;
        Ok(())
    })
    .unwrap();
    let t = db.catalog_ticket(1, peer).unwrap();
    let mut page = Page {
        account: 1,
        peer,
        cursor: None,
        scanned: Span { lo: 3, hi: 4 },
        resources: vec![],
    };
    let mut rows = vec![];
    for (message, name) in [
        (
            4,
            if peer == -1 {
                Some("blue sky.MP4")
            } else {
                None
            },
        ),
        (3, Some("archive.zip")),
    ] {
        let id = format!("document:{message}");
        let mut sources = vec![Source {
            source: id.clone(),
            quality: "1080p".into(),
        }];
        if message == 4 {
            sources.push(Source {
                source: "document:7".into(),
                quality: "720p".into(),
            });
        }
        page.resources.push(Resource {
            key: Key { message, item: 0 },
            published: i64::from(message),
            kind: Kind::Other,
            title: name.unwrap_or("blue sky").into(),
            origin: peer.to_string(),
            version: id.clone(),
            sources,
        });
        rows.push(json!({"message_id":message,"peer":peer.to_string(),"media_id":id,"kind":"file","name":name,"title":"100%_","caption":if message==4{"blue sky"}else{"pack"},"width":1920,"height":1080,"size":message*10}));
    }
    db.catalog_commit_preview(t, page, rows).unwrap()
}
fn run(db: &Store, root: &str, value: Value) -> Value {
    let root = root.to_owned();
    db.call(move |db| search(db, 1, &root, serde_json::from_value(value).unwrap()))
        .unwrap()
}
#[test]
fn a1_categories_and_cursor() {
    let (_tmp, db, root) = fixture();
    seed(&db, -1, false);
    for (kind, n) in [
        ("media", 1),
        ("files", 1),
        ("all", 2),
        ("video", 1),
        ("archive", 1),
    ] {
        let p = run(&db, &root, json!({"category":kind}));
        assert_eq!(p["matched"], n);
        assert_eq!(p["rows"].as_array().unwrap().len(), n);
    }
    let p = run(&db, &root, json!({"limit":1}));
    assert_eq!(p["rows"][0]["kind"], "video");
    assert!(p["after"].is_object());
    let q = run(&db, &root, json!({"limit":1,"after":p["after"]}));
    assert_eq!(q["rows"][0]["message_id"], 3);
    assert!(q["after"].is_null());
    assert_eq!(
        run(&db, &root, json!({"sort":"oldest"}))["rows"][0]["message_id"],
        3
    );
    println!("A1 MP4 two sources + archive: media=1 files=1 all=2; cursor 4->3; oldest 3");
}
#[test]
fn a2_scopes_and_filters() {
    let (_tmp, db, root) = fixture();
    seed(&db, -1, false);
    seed(&db, -2, false);
    seed(&db, -3, true);
    let p = run(&db, &root, json!({"text":"Sky BLUE"}));
    assert_eq!(p["matched"], 2);
    assert!(
        p["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["name"] == "未命名资源")
    );
    let a = run(
        &db,
        &root,
        json!({"text":"sky blue","filenameOnly":true,"minBytes":40,"maxBytes":40,"from":4,"to":4,"minEdge":1080}),
    );
    assert_eq!(a["matched"], 1);
    assert_eq!(a["rows"][0]["peer"], "-1");
    assert_eq!(a["rows"][0]["sourceTitle"], "source -1");
    for (q, n) in [
        (json!({"text":"未命名","filenameOnly":true}), 0),
        (json!({"text":"%_"}), 4),
        (json!({"includeRemoved":true,"text":"sky"}), 3),
        (json!({"peer":"-3","category":"all"}), 0),
        (json!({"minEdge":1081}), 0),
        (json!({"peer":"-2","category":"all"}), 2),
    ] {
        assert_eq!(run(&db, &root, q)["matched"], n);
    }
    db.call(move |c| {
        assert!(search(c, 2, &root, Query::default()).is_err());
        assert!(search(c, 1, "wrong", Query::default()).is_err());
        Ok(())
    })
    .unwrap();
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("A2 captions=2 name=1 source=-1 removed opt-in=3 wrong account/root rejected queue=0");
}
#[test]
fn a3_reopen_preferences_and_coverage() {
    let (tmp, db, root) = fixture();
    let t = seed(&db, -1, false);
    seed(&db, -2, false);
    let q = json!({"peer":"-1"});
    let p = run(&db, &root, q.clone());
    assert!(p["total"].is_null());
    assert_eq!(p["complete"], false);
    let path = root.clone();
    db.call(move |c| {
        c.execute(
            "UPDATE tracked_groups SET dialog=json_set(dialog,'$.resourceCount',200) WHERE peer=-1",
            [],
        )?;
        preferences(
            c,
            1,
            &path,
            Some("-1"),
            Some(Settings {
                category: "files".into(),
                sort: "oldest".into(),
                min_bytes: Some(30),
                ..Default::default()
            }),
        )?;
        Ok(())
    })
    .unwrap();
    let p = run(&db, &root, q.clone());
    assert_eq!(p["total"], 200);
    assert_eq!(p["complete"], false);
    db.catalog_commit(
        t,
        Page {
            account: 1,
            peer: -1,
            cursor: Some(2),
            scanned: Span { lo: 1, hi: 2 },
            resources: vec![],
        },
    )
    .unwrap();
    drop(db);
    let db = Store::open(&tmp.path().join("db")).unwrap();
    let p = run(&db, &root, q);
    assert_eq!(p["total"], 2);
    assert_eq!(p["complete"], true);
    db.call(move |c| {
        let a = preferences(c, 1, &root, Some("-1"), None)?;
        assert_eq!(
            (a.category.as_str(), a.sort.as_str(), a.min_bytes),
            ("files", "oldest", Some(30))
        );
        assert_eq!(
            preferences(c, 1, &root, Some("-2"), None)?.category,
            "media"
        );
        preferences(
            c,
            1,
            &root,
            None,
            Some(Settings {
                always_media: true,
                ..Default::default()
            }),
        )?;
        assert_eq!(
            preferences(c, 1, &root, Some("-1"), None)?.category,
            "media"
        );
        Ok(())
    })
    .unwrap();
    println!("A3 total unknown->~200->2; reopen A=files/oldest/30 B=media override=media");
}

#[test]
fn a1_intake_feed_search_agree_on_file_categories_and_long_caption() {
    let (_tmp, db, root) = fixture();
    db.call(|c| {
        c.execute(
            "INSERT INTO tracked_groups(account,peer,dialog,sort_key) VALUES(1,-7,'{}',1)",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let t = db.catalog_ticket(1, -7).unwrap();
    let items = [
        ("clip.MP4", "application/octet-stream", "video"),
        ("pack.ZIP", "application/zip", "archive"),
        ("book.pdf", "application/pdf", "document"),
        ("audio.bin", "audio/ogg", "audio"),
        ("clip.gif", "image/gif", "gif"),
        ("plain.bin", "application/octet-stream", "other"),
    ];
    let messages:Vec<_>=items.iter().enumerate().map(|(i,(name,mime,_))|{
        let id=6-i;
        json!({"id":id,"date":id,"chat":{"id":"-7","protected":false},"protected":false,"text":format!("{} keyword{id}","x".repeat(150)),"media":{"kind":"file","id":format!("document:{id}"),"name":name,"mime":mime,"size":15}})
    }).collect();
    let (page, rows) =
        crate::links::intake::scanned_page(t, json!({"items":messages,"next_cursor":null}), None)
            .unwrap()
            .unwrap();
    let t = db.catalog_commit_preview(t, page, rows).unwrap();
    let feed = db.feed_page(t, None, 120).unwrap();
    assert_eq!(feed["count"], 6);
    for (i, (_, _, category)) in items.iter().enumerate() {
        let row = &feed["rows"][i];
        assert_eq!(row["catalog"]["category"], *category);
        assert!(row["downloadBlocked"].is_string());
        let page = run(
            &db,
            &root,
            json!({"peer":"-7","category":category,"text":format!("keyword{}",6-i)}),
        );
        assert_eq!(page["matched"], 1);
        assert_eq!(page["rows"][0]["message_id"], row["message_id"]);
    }
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("FIXTURE intake->feed->search: 6 categories; caption beyond 100; blocked=6; tasks=0");
}

mod messages;
