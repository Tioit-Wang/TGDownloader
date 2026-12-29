use super::*;
use std::collections::{BTreeMap, HashSet};
use tauri_plugin_dialog::DialogExt;

#[derive(Default, Clone, Copy, PartialEq, Debug)]
struct Counts {
    ok: u64,
    failed: u64,
    bytes: u64,
    saved: u64,
}
impl Counts {
    fn add(&mut self, v: Self) {
        self.ok += v.ok;
        self.failed += v.failed;
        self.bytes += v.bytes;
        self.saved += v.saved;
    }
    fn report(self) -> Value {
        let n = self.ok + self.failed;
        json!({"ok":self.ok,"failed":self.failed,"bytes":self.bytes,"saved":self.saved,"percent":(n>0).then(||(10000*self.ok/n) as f64/100.)})
    }
}
const QUERY:&str="SELECT t.state,t.peer,t.relative,r.path,r.digest,r.bytes,r.finished,
 date(CASE WHEN t.state='failed' THEN t.failed_at ELSE r.finished END,'unixepoch','localtime')
 FROM tasks t LEFT JOIN receipts r ON r.rowid=(SELECT rowid FROM receipts WHERE t.state='completed' AND account=t.account AND peer=CAST(t.peer AS TEXT) AND message=t.message AND media=t.media AND (t.receipt_path IS NULL OR path=t.receipt_path) AND bytes=t.bytes ORDER BY finished DESC,rowid DESC LIMIT 1)
 WHERE t.account=? AND t.root=? AND t.state NOT IN ('removed','cancelled') ORDER BY r.finished,t.rowid";

pub(super) fn aggregate(db: &Connection, user: i64, root: &str) -> rusqlite::Result<Value> {
    let mut query = db.prepare(QUERY)?;
    let mut rows = query.query(params![user, root])?;
    let mut queue = BTreeMap::<String, u64>::new();
    let mut groups: [BTreeMap<String, Counts>; 4] = Default::default();
    let mut seen = HashSet::new();
    let mut total = Counts::default();
    let mut recent = VecDeque::new();
    let mut missing = 0;
    while let Some(row) = rows.next()? {
        let state: String = row.get(0)?;
        *queue.entry(state.clone()).or_default() += 1;
        if !matches!(state.as_str(), "completed" | "failed") {
            continue;
        }
        let peer = row.get::<_, i64>(1)?.to_string();
        let relative = row.get::<_, Option<String>>(2)?.unwrap_or_default();
        let name = relative.rsplit(['/', '\\']).next().unwrap_or_default();
        let ext = name
            .rsplit_once('.')
            .map(|(_, s)| s.to_ascii_lowercase())
            .filter(|s| FORMATS.contains(&s.as_str()))
            .unwrap_or_else(|| "其他".into());
        let day = row
            .get::<_, Option<String>>(7)?
            .unwrap_or_else(|| "未知".into());
        let month = day.get(..7).unwrap_or("未知").to_owned();
        let mut delta = Counts::default();
        if state == "failed" {
            delta.failed = 1;
        } else {
            let Some(path) = row.get::<_, Option<String>>(3)? else {
                missing += 1;
                continue;
            };
            let digest: String = row.get(4)?;
            delta.ok = 1;
            let bytes = row.get::<_, i64>(5)?;
            delta.bytes = u64::try_from(bytes)
                .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(5, bytes))?;
            if !seen.insert((path, digest, delta.bytes)) {
                delta.saved = delta.bytes;
            }
            if recent.len() == 5 {
                recent.pop_front();
            }
            recent.push_back(
                json!({"name":name,"finished":row.get::<_,i64>(6)?,"bytes":delta.bytes}),
            );
        }
        total.add(delta);
        for (map, key) in groups.iter_mut().zip([day, month, peer, ext]) {
            map.entry(key).or_default().add(delta);
        }
    }
    let mut output = json!({"queue":queue,"missing":missing,"total":total.report(),"recent":recent.into_iter().rev().collect::<Vec<_>>()});
    for (key, map) in ["day", "month", "source", "format"].into_iter().zip(groups) {
        let mut check = Counts::default();
        let entries: Vec<_> = map
            .into_iter()
            .rev()
            .map(|(label, c)| {
                check.add(c);
                json!({"label":label,"counts":c.report()})
            })
            .collect();
        if check != total {
            return Err(rusqlite::Error::InvalidQuery);
        }
        output[key] = json!(entries);
    }
    Ok(output)
}
fn redacted(report: &Value) -> Value {
    let sources: Vec<_> = report["source"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, row)| json!({"label":format!("来源 {}",i+1),"counts":row["counts"]}))
        .collect();
    json!({"total":report["total"],"day":report["day"],"month":report["month"],"format":report["format"],"source":sources,"missing":report["missing"],"basis":"本地日期；当前成功回执和失败任务；saved 为相同路径与摘要的额外引用字节"})
}
fn save(path: &Path, report: &Value) -> Result<()> {
    use std::io::Write;
    if !path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("json"))
    {
        return Err("请选择 JSON 文件");
    }
    let data = serde_json::to_vec_pretty(&redacted(report)).map_err(|_| "统计编码失败")?;
    let mut file = std::fs::File::create_new(path).map_err(|_| "请选择可写位置和未使用的文件名")?;
    if file.write_all(&data).and_then(|_| file.sync_all()).is_err() {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err("写入统计失败");
    }
    Ok(())
}
#[tauri::command]
pub async fn download_stats(app: tauri::AppHandle, export: bool) -> Result<Value> {
    static GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = GATE.try_acquire().map_err(|_| "统计处理中")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (_db, user, root) = context(&app)?;
        let db = reader(&crate::workspace::data_dir(&app)?.join("tasks.db"))?;
        let mut report = aggregate(&db, user, &root).map_err(|_| "统计读取或合计核对失败")?;
        report["free"] = json!(fs2::available_space(&root).ok());
        if export {
            report["exported"] = json!(false);
            if let Some(file) = app
                .dialog()
                .file()
                .add_filter("JSON", &["json"])
                .set_file_name("download-stats.json")
                .blocking_save_file()
            {
                save(&file.into_path().map_err(|_| "请选择本地路径")?, &report)?;
                report["exported"] = json!(true);
            }
        }
        Ok(report)
    })
    .await
    .map_err(|_| "统计线程异常")?
}

#[test]
fn reconcile_dates_duplicates_failures_and_private_export() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("db");
    let store = Store::open(&path).unwrap();
    store.register(1, "a".repeat(64)).unwrap();
    store.call(|db|{db.execute_batch("INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative) VALUES
 (1,-987654,1,'a',50,'completed','r','private.png'),(1,-222222,2,'a',50,'completed','r','private.png'),(1,-222222,3,'b',80,'waiting','r','secret.mp4'),(1,-222222,4,'c',100,'completed','r','lost.jpg'),(1,-222222,5,'d',100,'failed','other','other.jpg');
 INSERT INTO tasks(account,peer,message,media,bytes,state,root,relative) VALUES
 (1,-222222,6,'e',50,'removed','r','gone.png'),(1,-222222,7,'f',50,'cancelled','r','hidden.png'),(1,-222222,8,'g',50,'skipped','r','skip.png');
 UPDATE tasks SET state='failed' WHERE message=3;
 INSERT INTO receipts SELECT account,CAST(peer AS TEXT),message,media,'hidden/path',bytes,printf('%064d',1),25,2,CASE message WHEN 1 THEN 1705320000 ELSE 1707998400 END FROM tasks WHERE message<=2;")?;Ok(())}).unwrap();
    let db = reader(&path).unwrap();
    let report = aggregate(&db, 1, "r").unwrap();
    assert_eq!(
        report["total"],
        json!({"ok":2,"failed":1,"percent":66.66,"bytes":100,"saved":50})
    );
    assert_eq!(report["missing"], 1);
    assert_eq!(
        report["queue"],
        json!({"completed":3,"failed":1,"skipped":1})
    );
    assert_eq!(report["format"][0]["counts"]["ok"], 2);
    assert_eq!(report["month"][1]["label"], "2024-02");
    assert_eq!(report["day"][2]["label"], "2024-01-15");
    assert_eq!(
        aggregate(&db, 2, "r").unwrap()["total"]["percent"],
        Value::Null
    );
    let out = tmp.path().join("report.json");
    save(&out, &report).unwrap();
    assert!(save(&out, &report).is_err());
    assert!(save(&out.with_extension("exe"), &report).is_err());
    let text = std::fs::read_to_string(out).unwrap();
    for marker in [
        "private", "hidden", "secret", "-987654", "-222222", "recent",
    ] {
        assert!(!text.contains(marker))
    }
    let parsed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed["total"], report["total"]);
    assert_eq!(parsed["source"][0]["label"], "来源 1");
}
