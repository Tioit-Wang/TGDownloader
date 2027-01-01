use super::*;

// Resolve only against fresh Telegram metadata, never a path or variant supplied by a view.
pub(super) fn resolve_version(m: &Value, requested: &str) -> Result<Value> {
    let a = &m["media"];
    if a["id"] == requested {
        return Ok(m.clone());
    }
    if !matches!(a["kind"].as_str(), Some("video" | "document"))
        || !requested.starts_with("document:")
    {
        return Err("媒体已变更，请刷新");
    }
    // Telegram also puts HLS manifests, storyboards and other sidecars in alt_documents.
    // Never reinterpret those as video renditions, even for a stale cached selection.
    let variant = a["variants"]
        .as_array()
        .and_then(|list| list.iter().find(|v| v["media_id"] == requested))
        .filter(|v| video_variant(v))
        .ok_or("媒体已变更，请刷新")?;
    let mut fresh = m.clone();
    let target = &mut fresh["media"];
    target["id"] = json!(requested);
    for field in ["size", "width", "height", "mime"] {
        if !variant[field].is_null() {
            target[field] = variant[field].clone();
        }
    }
    if !variant["size"].is_u64() {
        return Err("视频版本大小未知");
    }
    Ok(fresh)
}

pub(super) fn decorate(m: &Value, mut row: Value) -> Value {
    let a = &m["media"];
    let mime = a["mime"].as_str().unwrap_or_default();
    let kind = match a["kind"].as_str() {
        Some("animation" | "gif") => "gif",
        Some("audio" | "voice") => "audio",
        Some("video" | "video_note") => "video",
        Some("photo") => "photo",
        _ if mime == "image/gif" => "gif",
        _ if mime.starts_with("image/") => "photo",
        _ if mime.starts_with("video/") => "video",
        _ if mime.starts_with("audio/") => "audio",
        _ if mime.is_empty() || mime == "application/octet-stream" => {
            match a["name"]
                .as_str()
                .and_then(|n| n.rsplit_once('.'))
                .map(|(_, ext)| ext.to_ascii_lowercase())
                .as_deref()
            {
                Some("mp4" | "mkv" | "webm" | "mov" | "avi") => "video",
                Some("gif") => "gif",
                Some("jpg" | "jpeg" | "webp" | "png") => "photo",
                Some("mp3" | "flac" | "ogg" | "wav" | "m4a") => "audio",
                _ => "file",
            }
        }
        _ => "file",
    };
    row["kind"] = json!(kind);
    for name in ["width", "height", "duration", "variants"] {
        if !a[name].is_null() {
            row[name] = a[name].clone();
        }
    }
    if kind == "video"
        && let Some(variants) = row["variants"].as_array_mut()
    {
        variants.retain(video_variant);
    }
    if let Some(name) = a["name"].as_str() {
        row["name"] = json!(name.chars().take(255).collect::<String>());
    }
    row["date"] = m["date"].clone();
    row
}

#[test]
fn real_version_only() {
    let m = json!({"id":5,"chat":{"id":"-10","protected":false},"protected":false,"media":{"kind":"video","id":"document:8","size":700,"mime":"video/mp4","variants":[{"media_id":"document:7","size":200,"width":1280,"height":720}]}});
    let current = resolve_version(&m, "document:7").unwrap();
    let r = media(&current).unwrap();
    assert_eq!(r["size"], 200);
    assert_eq!(r["path"], "-10/5_document_7.mp4");
    assert_eq!(m["media"]["id"], "document:8");
    assert!(resolve_version(&m, "document:77").is_err());
    let mut locked = current;
    locked["protected"] = json!(true);
    locked["expiring"] = json!(false);
    assert!(media(&locked).is_ok());
    locked["expiring"] = json!(true);
    assert!(media(&locked).is_err());
}

#[test]
fn quality_ticket_locks_bytes_and_upgrade_keeps_both_documents() {
    let m = json!({"id":5,"chat":{"id":"-10","protected":false},"protected":false,
        "media":{"kind":"video","mime":"video/mp4","id":"document:8","size":700,"width":1080,"height":1920,
            "variants":[{"media_id":"document:7","size":200,"width":720,"height":1280,"mime":"video/webm"}]}});
    let preview_for = |quality| {
        let f = Filter::all().with_quality(Some(quality)).unwrap();
        filtered_preview("https://t.me/c/12345/5", &f, |_| Ok(vec![m.clone()])).unwrap()
    };
    let mut preview = preview_for("720");
    assert_eq!(preview["bytes"], 200);
    let plan = download::Plan::new(1, "root".into(), String::new(), &preview).unwrap();
    preview["rows"][0]["path"] = json!("forged");
    let low = plan.select(Some(vec![0])).unwrap();
    assert_eq!(low[0]["path"], "-10/5_document_7.webm");
    let high = preview_for("best");
    assert_eq!(high["bytes"], 700);
    assert_eq!(high["rows"][0]["path"], "-10/5_document_8.mp4");
    let dir = tempfile::tempdir().unwrap();
    let db = crate::storage::Store::open(&dir.path().join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let enqueue = |rows| db.enqueue(1, "root".into(), rows).unwrap();
    assert_eq!(enqueue(low.clone()), 1);
    assert_eq!(enqueue(vec![high["rows"][0].clone()]), 1);
    assert_eq!(enqueue(low), 0);
    assert_eq!(db.queue_rows(1, "root".into()).unwrap().len(), 2);
}

#[test]
fn browse_categories_do_not_grant_download_permission() {
    for (kind, mime, expected) in [
        ("video", "video/quicktime", "video"),
        ("photo", "image/avif", "photo"),
        ("file", "application/pdf", "file"),
        ("audio", "application/octet-stream", "audio"),
        ("gif", "video/mp4", "gif"),
    ] {
        let mut m = json!({"id":5,"chat":{"id":"-10","protected":false},"protected":false,
            "media":{"kind":kind,"mime":mime,"id":"document:8","size":700}});
        let row = Filter::browsing().select(&m).unwrap();
        assert_eq!(row["kind"], expected);
        assert!(row["downloadBlocked"].is_string());
        assert!(Filter::all().select(&m).is_err());
        m["expiring"] = json!(true);
        assert!(Filter::browsing().select(&m).is_err());
    }
}

fn video_variant(v: &Value) -> bool {
    matches!(
        v["mime"].as_str(),
        None | Some("video/mp4" | "video/webm" | "video/x-matroska")
    )
}

#[test]
fn video_sidecars_are_not_quality_levels() {
    let m = json!({"id":1,"chat":{"id":"-1","protected":false},"protected":false,
        "media":{"id":"document:1","kind":"video","mime":"video/mp4","size":9000,"variants":[
            {"media_id":"document:1","size":9000,"mime":"video/mp4"},
            {"media_id":"document:2","size":120,"mime":"application/x-mpegurl"},
            {"media_id":"document:3","size":100,"mime":"image/jpeg"},
            {"media_id":"document:4","size":4000,"mime":"video/mp4"}]}});
    assert_eq!(media(&m).unwrap()["variants"].as_array().unwrap().len(), 2);
    assert!(resolve_version(&m, "document:2").is_err());
    assert!(resolve_version(&m, "document:3").is_err());
    assert_eq!(
        Filter::all()
            .with_quality(Some("smallest"))
            .unwrap()
            .select(&m)
            .unwrap()["size"],
        4000
    );
}
