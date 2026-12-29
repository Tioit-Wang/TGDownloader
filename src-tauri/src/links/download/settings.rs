use super::*;
use std::{fs::File, io::Write};
use tauri_plugin_dialog::DialogExt;

const FORMAT: &str = "tg-downloader/quota-v1";
fn check(path: &Path) -> Result<()> {
    if !path
        .extension()
        .is_some_and(|v| v.eq_ignore_ascii_case("json"))
    {
        return Err("仅支持 JSON 配置");
    }
    Ok(())
}
fn save(path: &Path, q: &Value) -> Result<()> {
    check(path)?;
    let doc = json!({"format":FORMAT,"bytes":[q["daily"],q["monthly"]],"utcMinutes":[q["start"],q["end"]]});
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|_| "配置编码失败")?;
    let mut f = File::create_new(path).map_err(|_| "请选择未使用的文件名和可写位置")?;
    if f.write_all(&bytes).and_then(|_| f.sync_all()).is_err() {
        drop(f);
        let _ = std::fs::remove_file(path);
        return Err("写入配置失败");
    }
    Ok(())
}
fn load(path: &Path) -> Result<[i64; 4]> {
    check(path)?;
    const BAD: &str = "额度配置格式或范围无效";
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 4096)
    {
        return Err(BAD);
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| BAD)?
        .take(4097)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD)?;
    if bytes.len() > 4096 {
        return Err(BAD);
    }
    let doc: Value = serde_json::from_slice(&bytes).map_err(|_| BAD)?;
    if doc["format"] != FORMAT || doc.as_object().is_none_or(|o| o.len() != 3) {
        return Err(BAD);
    }
    let [daily, monthly]: [i64; 2] =
        serde_json::from_value(doc["bytes"].clone()).map_err(|_| BAD)?;
    let [start, end]: [i64; 2] =
        serde_json::from_value(doc["utcMinutes"].clone()).map_err(|_| BAD)?;
    if ![daily, monthly]
        .iter()
        .all(|v| (1..=9_000_000_000_000_000).contains(v))
        || ![start, end].iter().all(|v| (0..1440).contains(v))
    {
        return Err(BAD);
    }
    Ok([daily, monthly, start, end])
}
#[tauri::command]
pub async fn quota_file(app: tauri::AppHandle, export: bool) -> Result<Option<Value>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user) = account_store(&app)?;
        let picker = app.dialog().file().add_filter("JSON", &["json"]);
        let picked = if export {
            picker.set_file_name("tg-quota.json").blocking_save_file()
        } else {
            picker.blocking_pick_file()
        };
        let Some(file) = picked else { return Ok(None) };
        let path = file.into_path().map_err(|_| "请选择本地文件")?;
        if export {
            save(&path, &db.quota(user, None).map_err(|_| "读取额度失败")?)?;
            Ok(Some(json!(true)))
        } else {
            Ok(Some(json!(load(&path)?)))
        }
    })
    .await
    .map_err(|_| "配置操作异常")?
}
#[test]
fn redacted_quota_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let p = tmp.path().join("settings.json");
    let db = Store::open(&tmp.path().join("tasks.db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    let values = [123456789, 600000000000, 1380, 60];
    let mut q = db.quota(42, Some(values)).unwrap();
    q["token"] = json!("private");
    save(&p, &q).unwrap();
    assert!(save(&p, &q).is_err());
    assert!(save(&p.with_extension("exe"), &q).is_err());
    let text = std::fs::read_to_string(&p).unwrap();
    assert!(!text.contains("private") && !text.contains("today"));
    db.quota(42, Some([1, 2, 0, 0])).unwrap();
    let preview = load(&p).unwrap();
    assert_eq!(preview, values);
    assert_eq!(db.quota(42, None).unwrap()["daily"], 1);
    assert_eq!(db.quota(42, Some(preview)).unwrap()["daily"], 123456789);
    for bad in [
        text.replace("1380", "1440"),
        text.replace("123456789", "0"),
        text.replace("v1", "v2"),
        text.replacen('{', "{\"extra\":1,", 1),
        " ".repeat(4097),
    ] {
        std::fs::write(&p, bad).unwrap();
        assert!(load(&p).is_err());
    }
}
