//! Local boundary for updates from an authenticated Bot API polling session.
use super::{Error, Result, Store, queue::Control};
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;
mod pending;
pub mod vault;
pub(super) use pending::PENDING_SCHEMA;
pub(crate) use pending::Pending;

pub(super) const SCHEMA: &str = "CREATE TABLE bot_seen(account INTEGER NOT NULL REFERENCES accounts(id),bot INTEGER NOT NULL CHECK(bot>0),update_id INTEGER NOT NULL CHECK(update_id>=0),PRIMARY KEY(account,bot,update_id)) STRICT;";

pub(crate) fn owner_text(owner: i64, update: &Value) -> Option<&str> {
    let m = &update["message"];
    if owner <= 0
        || m["chat"]["type"] != "private"
        || m["chat"]["id"] != owner
        || m["from"]["id"] != owner
        || m["from"]["is_bot"] != false
        || [
            "forward_origin",
            "forward_date",
            "sender_chat",
            "via_bot",
            "business_connection_id",
        ]
        .iter()
        .any(|key| m.get(*key).is_some())
    {
        return None;
    }
    m["text"].as_str().filter(|s| s.len() <= 4096)
}

fn parse_control(text: &str) -> Option<(Control, Vec<i64>)> {
    let mut parts = text.split_ascii_whitespace();
    let action = match parts.next()? {
        "/pause" => Control::Pause,
        "/resume" => Control::Resume,
        "/cancel" => Control::Cancel,
        "/retry" => Control::Retry,
        _ => return None,
    };
    let mut ids = Vec::new();
    for arg in parts {
        if ids.len() >= 100 || !arg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        ids.push(arg.parse::<i64>().ok().filter(|id| *id > 0)?);
    }
    ids.sort_unstable();
    ids.dedup();
    (!ids.is_empty()).then_some((action, ids))
}

impl Store {
    /// `account`, `bot` and `root` are fixed by the local session, never by chat text.
    pub fn bot_update(
        &self,
        account: i64,
        bot: i64,
        root: String,
        update: Value,
    ) -> Result<Option<String>> {
        let Some(text) = owner_text(account, &update) else {
            return Ok(None);
        };
        let Some(id) = update["update_id"].as_i64().filter(|n| *n >= 0) else {
            return Ok(None);
        };
        let free = (text.trim() == "/disk")
            .then(|| fs2::available_space(&root).ok())
            .flatten();
        let text = text.trim().to_owned();
        self.call(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if bot<=0 || root.is_empty() || !tx.query_row("SELECT count(*)=1 AND min(id)=? FROM active_accounts",[account],|r|r.get::<_,bool>(0))? {return Err(Error::WrongAccount)}
            if tx.execute("INSERT INTO bot_seen SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM bot_pending WHERE account=?1 AND bot=?2 AND update_id=?3) ON CONFLICT DO NOTHING",params![account,bot,id])?==0 {return Ok(None)}
            let reply=match text.as_str(){
                "/start"|"/help"=>"/queue 最近 20 项；/status 状态汇总；/stats 文件统计；/disk 磁盘空间；/pause /resume /cancel /retry 后跟任务编号，多个编号用空格分隔。继续和重试只改变队列状态。直接发送消息链接或 /add 后跟链接（空格或换行分隔，最多 100 条）。提交只入队，下载在桌面启动；历史资源请在桌面资源页勾选。".into(),
                "/stats"=>tx.query_row("SELECT count(*),count(*) FILTER(WHERE state='completed'),coalesce(sum(bytes) FILTER(WHERE state='completed'),0) FROM tasks WHERE account=? AND root=? AND state NOT IN ('cancelled','removed')",params![account,root],|r|{
                    let (total,done,bytes)=(r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?);
                    Ok(format!("当前目录：共 {total} 项，完成 {done} 项，完成文件 {bytes} 字节（含复用，非代理计费量）"))
                })?,
                "/disk"=>match free{
                    Some(free)=>{
                        let reserve:i64=tx.query_row("SELECT reserve_gib FROM volume_policy WHERE id=1",[],|r|r.get(0))?;
                        format!("媒体盘可用 {:.2} GiB，安全预留 {reserve} GiB",free as f64 / super::volume::GIB as f64)
                    },
                    None=>"媒体目录不可用，请在桌面检查".into()
                },
                "/queue"|"/status"=>{
                    let sql=if text=="/queue"{"SELECT '#'||rowid||' '||state FROM tasks WHERE account=? AND root=? AND state NOT IN ('cancelled','removed') ORDER BY rowid DESC LIMIT 20"}else{"SELECT state||' '||count(*) FROM tasks WHERE account=? AND root=? AND state NOT IN ('cancelled','removed') GROUP BY state ORDER BY state"};
                    let mut stmt=tx.prepare(sql)?;
                    let lines=stmt.query_map(params![account,root],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    if lines.is_empty(){"当前目录队列为空".into()}else{lines.join("\n")}
                },
                _=>if let Some((action,ids))=parse_control(&text){
                    let changed=Self::control_tx(&tx,account,Some(&root),ids,action)?;
                    format!("已更新 {changed} 项")
                }else{"命令或编号无效，请发送 /help".into()}
            };
            tx.commit()?;Ok(Some(reply))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn msg(id: i64, text: &str) -> Value {
        json!({"update_id":id,"message":{"from":{"id":42,"is_bot":false},"chat":{"id":42,"type":"private"},"text":text}})
    }
    #[test]
    fn bot_owner_private_only() {
        for (key, value) in [
            ("/message/from/id", json!(7)),
            ("/message/chat/id", json!(7)),
            ("/message/chat/type", json!("group")),
            ("/message/from/is_bot", json!(true)),
        ] {
            let mut u = msg(1, "/pause 1");
            *u.pointer_mut(key).unwrap() = value;
            assert_eq!(owner_text(42, &u), None);
        }
        let mut u = msg(1, "/pause 1");
        u["message"]["forward_origin"] = json!({});
        assert!(owner_text(42, &u).is_none());
        for bad in [
            "/cancel",
            "/cancel 1 -2",
            "/retry 0",
            "/pause 1 abc",
            "/delete 1",
        ] {
            assert!(parse_control(bad).is_none())
        }
    }
    #[test]
    fn stats_and_disk_hide_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Store::open(&tmp.path().join("db")).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        let root = tmp.path().to_str().unwrap().to_string();
        for (n, path) in [(1, root.clone()), (2, "other".into())] {
            db.enqueue(42,path,vec![json!({"peer":"-7","message_id":n,"media_id":"photo:1","size":3,"path":"-7/private.jpg"})]).unwrap();
        }
        let ask = |n, text: &str| {
            db.bot_update(42, 55, root.clone(), msg(n, text))
                .unwrap()
                .unwrap()
        };
        assert!(ask(1, "/stats").contains("共 1 项，完成 0 项"));
        let disk = ask(2, "/disk");
        assert!(disk.contains("安全预留 5 GiB") && !disk.contains(&root));
        db.volume_reserve(Some(50)).unwrap();
        let changed = ask(3, "/disk");
        assert!(changed.contains("安全预留 50 GiB") && !changed.contains(&root));
    }
    #[test]
    fn bot_atomic_replay_root_and_desktop_controls() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("db");
        let db = Store::open(&path).unwrap();
        db.register(42, "a".repeat(64)).unwrap();
        for (n, root) in [(1, "root"), (2, "other")] {
            db.enqueue(42,root.into(),vec![json!({"peer":"-7","message_id":n,"media_id":"photo:1","size":3,"path":"-7/private.jpg"})]).unwrap();
        }
        let send = |db: &Store, n, text: &str| db.bot_update(42, 55, "root".into(), msg(n, text));
        db.call(|db|{db.execute_batch("CREATE TRIGGER reject_pause BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'test'); END;")?;Ok(())}).unwrap();
        assert!(send(&db, 10, "/pause 1 2").is_err());
        db.call(|db| {
            db.execute_batch("DROP TRIGGER reject_pause")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            send(&db, 10, "/pause 1 1 2").unwrap().as_deref(),
            Some("已更新 1 项")
        );
        assert_eq!(
            db.queue_rows(42, "other".into()).unwrap()[0]["state"],
            "waiting"
        );
        assert!(db.control(42, 1, Control::Resume).unwrap());
        drop(db);
        let db = Store::open(&path).unwrap();
        assert_eq!(send(&db, 10, "/pause 1").unwrap(), None);
        assert_eq!(
            send(&db, 11, "/queue").unwrap().as_deref(),
            Some("#1 waiting")
        );
        assert_eq!(
            send(&db, 12, "/status").unwrap().as_deref(),
            Some("waiting 1")
        );
        assert!(
            db.bot_update(7, 55, "root".into(), msg(13, "/cancel 1"))
                .unwrap()
                .is_none()
        );
        db.register(7, "b".repeat(64)).unwrap();
        assert!(send(&db, 14, "/cancel 1").is_err());
    }
}
