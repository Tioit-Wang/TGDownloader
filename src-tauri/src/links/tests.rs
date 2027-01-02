use super::*;
#[test]
fn public_private_topic_and_single() {
    assert_eq!(parse(" https://t.me/News_1/7 ").unwrap().peer, "@news_1");
    let link = parse("t.me/c/1234567890/4/12?single").unwrap();
    assert_eq!(link.peer, "-1001234567890");
    assert_eq!(link.id, 12);
    assert!(!link.single);
    assert_eq!(link, parse("t.me/c/1234567890/4/12").unwrap());
    for bad in [
        "https://t.me.evil/a/1",
        "t.me/a/0",
        "t.me/c/0/1",
        "t.me/+join/1",
        "t.me/a/2?comment=4",
        "t.me/../4",
        "t.me/a/2147483648",
        "t.me/a/1#3",
    ] {
        assert!(parse(bad).is_none(), "{bad}");
    }
    assert!(preview(&"t.me/news/1\n".repeat(101), |_| panic!()).is_err());
}
fn sample(id: i32) -> Value {
    json!({"id":id,"group_id":"9","text":"相册","protected":false,"chat":{"id":"-10","protected":false},"media":{"kind":"photo","id":"photo:77","mime":"image/jpeg","size":125,"name":"../../evil.exe"}})
}
#[test]
fn single_member_link_selects_mixed_album_once() {
    let mut video = sample(2);
    video["media"] = json!({"kind":"video","mime":"video/mp4","id":"document:42","size":250});
    let mut calls = 0;
    let result = preview("t.me/news/2?single\nt.me/news/2", |link| {
        calls += 1;
        assert!(!link.single);
        Ok(vec![sample(1), video.clone()])
    })
    .unwrap();
    assert_eq!(calls, 1);
    assert_eq!(result["count"], 2);
    assert_eq!(result["bytes"], 375);
    assert_eq!(result["rows"][2]["reason"], "重复链接");
}
#[test]
fn album_duplicate_size_and_safe_path() {
    let mut calls = 0;
    let r = preview(
        "t.me/News/1\ninvalid\nhttps://t.me/news/1\nt.me/news/2",
        |_| {
            calls += 1;
            Ok(vec![sample(1), sample(2)])
        },
    )
    .unwrap();
    assert_eq!(calls, 2);
    assert_eq!(r["count"], 2);
    assert_eq!(r["bytes"], 250);
    assert_eq!(r["rows"][0]["path"], "-10/1_photo_77.jpg");
    assert_eq!(r["rows"][0]["album"], "9");
    assert_eq!(r["rows"][2]["line"], 2);
    assert_eq!(r["rows"][3]["reason"], "重复链接");
    assert_eq!(r["rows"][4]["reason"], "重复媒体来源");
}
#[test]
fn filter_formats_documents_and_bounds() {
    for (kind, mime, ext) in [
        ("photo", "image/jpeg", "jpg"),
        ("video", "video/mp4", "mp4"),
        ("document", "image/jpeg", "jpg"),
        ("document", "image/png", "png"),
        ("document", "image/webp", "webp"),
        ("document", "video/mp4", "mp4"),
        ("document", "video/webm", "webm"),
        ("document", "video/x-matroska", "mkv"),
    ] {
        let mut m = sample(1);
        let key = if kind == "photo" {
            "photo:77"
        } else {
            "document:77"
        };
        m["media"] = json!({"kind":kind,"mime":mime,"id":key,"size":125,"name":"misleading.exe"});
        let rule = Filter::new(vec![ext.into()], 125, 126).unwrap();
        for n in [124, 125, 126, 127] {
            m["media"]["size"] = json!(n);
            assert_eq!(rule.select(&m).is_ok(), (125..=126).contains(&n));
        }
    }
    for (format, min, max) in [
        ("exe", 0, 1),
        ("jpg", 1, 0),
        ("jpg", 10, 9),
        ("png", 0, (8 << 30) + 1),
    ] {
        assert!(Filter::new(vec![format.into()], min, max).is_err());
    }
    assert!(Filter::new(vec![], 0, 1).is_err());
}
#[test]
fn mixed_album_filter_keeps_denial_reasons_and_exact_total() {
    let rule = Filter::new(vec!["mp4".into()], 125, 125).unwrap();
    let mut doc = sample(2);
    doc["media"] = json!({"kind":"document","mime":"video/mp4","id":"document:42","size":125});
    let mut denied = sample(3);
    denied["expiring"] = json!(true);
    let mut large = doc.clone();
    large["id"] = json!(4);
    large["media"]["size"] = json!(126);
    let result = filtered_preview("t.me/news/1\nt.me/news/5", &rule, |link| {
        if link.id == 5 {
            Err("无权限或会话不可访问")
        } else {
            Ok(vec![sample(1), doc.clone(), denied.clone(), large.clone()])
        }
    })
    .unwrap();
    assert_eq!(result["count"], 1);
    assert_eq!(result["bytes"], 125);
    let rows = &result["rows"];
    assert_eq!(rows[0]["reason"], "已筛除：格式不匹配");
    assert_eq!(rows[1]["path"], "-10/2_document_42.mp4");
    assert_eq!(rows[2]["reason"], "限时消息禁止保存");
    assert_eq!(rows[3]["reason"], "已筛除：大小超出范围");
    assert_eq!(rows[4]["reason"], "无权限或会话不可访问");
    for i in [0, 2, 3, 4] {
        assert!(rows[i].get("path").is_none());
    }
}
#[test]
fn forwarding_flags_are_not_read_denials() {
    for (chat, message) in [(false, true), (true, false), (true, true)] {
        let mut m = sample(1);
        m["chat"]["protected"] = json!(chat);
        m["protected"] = json!(message);
        if message {
            assert!(media(&m).is_err(), "legacy engine cannot distinguish TTL");
        }
        m["expiring"] = json!(false);
        assert!(Filter::browsing().select(&m).is_ok());
        assert!(media(&m).is_ok());
        m["expiring"] = json!(true);
        assert!(Filter::browsing().select(&m).is_err());
        assert!(media(&m).is_err());
    }
}
#[test]
fn invalid_and_unsupported_are_not_counted() {
    let mut a = sample(1);
    a["protected"] = Value::Null;
    let mut b = sample(2);
    b["chat"]["protected"] = json!("true");
    let mut c = sample(3);
    c["media"]["mime"] = json!("application/octet-stream");
    let r = preview("t.me/news/1", |_| Ok(vec![a.clone(), b.clone(), c.clone()])).unwrap();
    assert_eq!(r["count"], 0);
    assert_eq!(r["bytes"], 0);
    assert!(
        r["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v.get("path").is_none() && v["reason"].is_string())
    );
}
#[test]
fn group_preview_validation_lines_and_totals() {
    for good in ["-1", "-10", "-1001234567890"] {
        assert!(group_id(good).is_ok(), "{good}");
    }
    for bad in [
        "",
        "-",
        "0",
        "10",
        "--10",
        "-01",
        "-10x",
        "-1,-2",
        "- 10",
        "@group",
        "-9223372036854775809",
    ] {
        assert!(group_id(bad).is_err(), "{bad}");
    }
    let candidate = preview_mode("", Some("-10"), None).unwrap().unwrap();
    assert_eq!(candidate.request("-10")["page"]["limit"], 32);
    assert!(preview_mode("t.me/news/1", Some("-10"), None).is_err());
    assert!(preview_mode(" \n", Some("-10"), Some(50)).is_ok());
    assert!(preview_mode("", Some("-10"), Some(0)).is_err());
    assert!(preview_mode("", None, None).unwrap().is_none());
    assert!(preview_mode("", None, Some(50)).is_err());
    assert!(preview_mode("", Some("10"), None).is_err());
    let row = |id: i32, path: &str, size: u64| json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":size,"path":path});
    let result = group_result(
        vec![
            row(3, "-10/3_photo_3.jpg", 10),
            row(2, "-10/3_photo_3.jpg", 10),
            row(1, "-10/1_photo_1.jpg", 5),
        ],
        2,
        Some(50),
    )
    .unwrap();
    assert_eq!(result["count"], 2);
    assert_eq!(result["bytes"], 15);
    assert_eq!(result["skipped"], 3);
    assert_eq!(result["next"], 50);
    let rows = result["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["line"], 1);
    assert_eq!(rows[0]["message_id"], 3);
    assert_eq!(rows[1]["line"], 2);
    assert_eq!(rows[1]["message_id"], 1);
    let empty = group_result(vec![], 0, None).unwrap();
    assert_eq!(empty["next"], Value::Null);
    assert_eq!(empty["count"], 0);
    assert!(group_result(vec![json!({"size":1})], 0, None).is_err());
    assert!(group_result(vec![json!({"path":"a"})], 0, None).is_err());
}

#[test]
fn desktop_preview_stops_requests_after_flood_wait() {
    let mut calls = vec![];
    let result = preview("t.me/news/1\nt.me/news/2\nt.me/news/3", |link| {
        calls.push(link.id);
        if link.id == 2 {
            return Err(PLATFORM_WAIT);
        }
        Ok(vec![sample(link.id)])
    })
    .unwrap();
    assert_eq!(calls, [1, 2]);
    assert_eq!(result["count"], 1);
    assert_eq!(result["rows"][2]["line"], 3);
    assert_eq!(result["rows"][2]["reason"], "平台等待，未发起请求");
}
