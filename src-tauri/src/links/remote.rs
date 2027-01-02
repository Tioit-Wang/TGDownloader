use super::*;
use crate::storage::{Store, bot::Pending};
use std::sync::Arc;

// Explicit business failures get one user-facing reply. A failed durable
// commit must instead leave the update pending and the poll offset unchanged.
#[derive(Debug)]
pub(crate) enum Failure {
    Reply(&'static str),
    Retry(crate::storage::Error),
}
impl From<&'static str> for Failure {
    fn from(message: &'static str) -> Self {
        Self::Reply(message)
    }
}
impl Failure {
    pub(super) fn message(self) -> &'static str {
        match self {
            Self::Reply(message) => message,
            Self::Retry(_) => "保存运行记录失败，重启后核对下载任务",
        }
    }
}
pub(crate) type Outcome<T> = std::result::Result<T, Failure>;

pub(crate) fn quality(value: String) -> Result<String> {
    Filter::all().with_quality(Some(&value))?;
    Ok(value)
}

pub(crate) enum Command {
    Links(String),
    Range(String, i32, i32),
    Sync(i64),
}
pub(crate) fn parse_command(text: &str) -> Option<Command> {
    let args: Vec<_> = text.split_ascii_whitespace().collect();
    match args.as_slice() {
        ["/range", peer, a, b] => {
            let n = peer.parse::<i64>().ok()?;
            let (a, b) = (positive(a)?, positive(b)?);
            (n < 0 && n.to_string() == *peer && b >= a && b - a < 1000)
                .then(|| Command::Range(n.to_string(), a, b))
        }
        ["/sync", id] if id.bytes().all(|b| b.is_ascii_digit()) => {
            id.parse().ok().filter(|n| *n > 0).map(Command::Sync)
        }
        _ => {
            let lines = args.strip_prefix(&["/add"]).unwrap_or(&args);
            (!lines.is_empty()
                && lines.len() <= 100
                && lines.iter().all(|line| parse(line).is_some()))
            .then(|| Command::Links(lines.join("\n")))
        }
    }
}
pub(super) fn revision(db: &Store, user: i64, root: &str, id: i64) -> Result<i64> {
    db.subscriptions(user)
        .map_err(|_| "读取订阅失败")?
        .iter()
        .find(|s| {
            s["id"] == id
                && s["root"] == root
                && s["paused"] == false
                && s["options"]["mode"] != "all"
        })
        .and_then(|s| s["revision"].as_i64())
        .ok_or("请核对订阅、目录和暂停状态；全部历史请在桌面操作")
}
fn link_preview(
    text: &str,
    quality: &str,
    lookup: impl FnMut(&Link) -> Result<Vec<Value>>,
) -> Result<Value> {
    let filter = Filter::all().with_quality(Some(quality))?;
    filtered_preview(text, &filter, lookup)
}
fn submit(
    db: &Store,
    user: i64,
    root: String,
    proxy: String,
    preview: Value,
    pending: Pending,
) -> Outcome<String> {
    let plan = download::Plan::new(user as u64, root.clone().into(), proxy, &preview)?;
    let rows = plan.items.into_iter().flatten().collect::<Vec<_>>();
    let added = db
        .enqueue_remote(pending, root, rows)
        .map_err(Failure::Retry)?;
    let mut reasons = std::collections::BTreeMap::new();
    for row in preview["rows"].as_array().ok_or("预览无效")? {
        if let Some(reason) = row["reason"].as_str() {
            *reasons.entry(reason).or_insert(0) += 1;
        }
    }
    if added > 0 {
        download::automatic::wake();
    }
    let mut reply = format!("可保存 {} 项，新增下载任务 {added} 项", preview["count"]);
    for (reason, n) in reasons {
        reply.push_str(&format!("\n跳过 {n} 项：{reason}"));
    }
    Ok(reply)
}
// A parsed legacy command is not an authorization to replay old plans.
fn authorize(command: &Command) -> Result<()> {
    match command {
        Command::Links(_) => Ok(()),
        Command::Sync(_) => Err("旧计划已停用，请在桌面设置新增订阅"),
        Command::Range(..) => Err("历史资源请在桌面资源页勾选下载"),
    }
}

#[test]
fn v11_bot_rejects_legacy_plans_and_history_before_execution() {
    for text in ["/sync 1", "/range -7 1 8"] {
        assert!(authorize(&parse_command(text).unwrap()).is_err());
    }
    assert!(authorize(&parse_command("/add t.me/news/1").unwrap()).is_ok());
}

pub(crate) fn run(
    app: tauri::AppHandle,
    db: Arc<Store>,
    user: i64,
    root: String,
    proxy: String,
    command: Command,
    pending: Pending,
) -> Outcome<String> {
    let (_, current, path) = download::context(&app)?;
    if current != user || path != root {
        return Err("账号或目录已改变，请重启 Bot".into());
    }
    authorize(&command)?;
    if let Command::Links(text) = command {
        if db.cooling(user).map_err(Failure::Retry)? {
            return Err("平台等待尚未结束".into());
        }
        let (mut worker, path, owner) = super::browse::standalone(|| {
            crate::workspace::connect_root(
                crate::workspace::data_dir(&app)?,
                proxy.clone(),
                root.clone().into(),
            )
        })?;
        if owner != user as u64 || path.to_str() != Some(&root) {
            return Err("账号或目录已改变".into());
        }
        let mut waiting = false;
        let preview = link_preview(&text, &pending.quality, |link| {
            let result = resolve(&mut worker, link);
            waiting = matches!(result, Err(PLATFORM_WAIT));
            result
        })?;
        if waiting {
            db.scan_wait(user, download::wait_seconds(&mut worker))
                .map_err(Failure::Retry)?;
        }
        submit(&db, user, root, proxy, preview, pending)
    } else {
        let result = history::remote_scan(app, db, user, root, proxy, command, pending)?;
        Ok(format!(
            "本轮新增下载任务 {} 项{}",
            result["added"],
            if result["limited"] != 0 {
                "，达到上限，可再次发送命令继续"
            } else {
                ""
            }
        ))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bot_link_quality() {
        let msg = json!({"id":7,"protected":false,"chat":{"id":"-10","protected":false},
            "media":{"kind":"video","mime":"video/mp4","id":"document:1","size":500,"width":1920,"height":1080,
                "variants":[{"media_id":"document:2","size":200,"width":1280,"height":720}]}});
        for (q, bytes) in [
            ("original", 500),
            ("720", 200),
            ("best", 500),
            ("smallest", 200),
        ] {
            let q = quality(q.into()).unwrap();
            let preview = link_preview("t.me/news/7", &q, |_| Ok(vec![msg.clone()])).unwrap();
            assert_eq!(preview["bytes"], bytes);
        }
        assert!(quality("999".into()).is_err());
    }

    #[test]
    fn bot_remote_bounds() {
        assert!(matches!(
            parse_command("/range -1001 2 1001"),
            Some(Command::Range(_, 2, 1001))
        ));
        assert!(matches!(
            parse_command("/sync 123"),
            Some(Command::Sync(123))
        ));
        for bad in [
            "/sync 0",
            "/sync 1 all",
            "/add",
            "/range 1 1 2",
            "/range -7 2 1",
            "/range -7 1 1001",
            "/add t.me/news/1 file:///tmp",
            "/range -7 all",
        ] {
            assert!(parse_command(bad).is_none());
        }
        assert!(parse_command(&"t.me/news/1 ".repeat(101)).is_none());
    }
    #[test]
    fn bot_remote_batch_and_sync_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("db")).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        let Command::Links(text) =
            parse_command("/add t.me/news/1 https://t.me/news/2\nt.me/news/1").unwrap()
        else {
            panic!()
        };
        let preview=filtered_preview(&text,&Filter::all(),|link|Ok(vec![json!({"id":link.id,"expiring":link.id==2,"protected":false,"chat":{"id":"-10","protected":false},"media":{"kind":"photo","id":"photo:77","mime":"image/jpeg","size":125}})])).unwrap();
        let send = |id| {
            let update = json!({"update_id":id,"message":{"from":{"id":42,"is_bot":false},"chat":{"id":42,"type":"private"},"text":text}});
            let pending = db
                .prepare_remote(42, 55, "root", &update, "original".into())
                .unwrap()
                .unwrap();
            submit(
                &db,
                42,
                "root".into(),
                "127.0.0.1:7890".into(),
                preview.clone(),
                pending,
            )
            .unwrap()
        };
        let reply = send(1);
        assert!(
            reply.contains("新增下载任务 1 项")
                && reply.contains("重复链接")
                && reply.contains("跳过"),
            "{reply}"
        );
        assert!(send(2).contains("新增下载任务 0 项"));
        assert_eq!(db.queue_rows(42, "root".into()).unwrap().len(), 1);
        for (peer, mode) in [(-7, "week"), (-8, "all")] {
            let id = db
                .add_subscription(42, peer, "root".into(), json!({"mode":mode}))
                .unwrap();
            let rev = revision(&db, 42, "root", id);
            assert_eq!(rev.is_ok(), mode == "week");
            if let Ok(rev) = rev {
                db.change_subscription(
                    42,
                    id,
                    rev,
                    crate::storage::subscriptions::Change::Pause(true),
                )
                .unwrap();
                assert!(revision(&db, 42, "root", id).is_err());
            }
            assert!(revision(&db, 42, "other", id).is_err());
        }
    }
}
