use crate::{
    profile::Profile,
    storage::{Error, Result, Store},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{num::NonZeroU64, path::Path};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

fn empty(c: &rusqlite::Connection) -> Result<()> {
    if c.query_row("SELECT EXISTS(SELECT 1 FROM active_accounts) OR EXISTS(SELECT 1 FROM signed_out WHERE pending=1)",[],|r|r.get::<_,bool>(0))? {return Err(Error::WrongAccount)}
    Ok(())
}
// Kept here alongside the login protocol. Only numeric loopback ports and the
// engine's verified registration metadata are durable, never login inputs.
fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS account_proxy(
        account INTEGER PRIMARY KEY REFERENCES accounts(id),
        port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)) STRICT;
        CREATE TABLE IF NOT EXISTS login_pending(
        slot INTEGER PRIMARY KEY CHECK(slot=1), attempt TEXT NOT NULL CHECK(length(attempt)=32),
        port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
        user INTEGER, binding TEXT, digest BLOB,
        CHECK((user IS NULL AND binding IS NULL AND digest IS NULL) OR
              (user>0 AND length(binding)=64 AND length(digest)=32))) STRICT;",
    )?;
    Ok(())
}

pub(super) fn require_empty(db: &Store) -> super::Reply {
    db.call(|c| {
        schema(c)?;
        empty(c)?;
        if c.query_row("SELECT EXISTS(SELECT 1 FROM login_pending)", [], |r| {
            r.get(0)
        })? {
            return Err(Error::WrongAccount);
        }
        Ok(())
    })
    .map_err(|_| "已有账号或登记未完成，请重新检查本机状态")
}

pub(super) fn prepare(db: &Store, attempt: String, proxy: &str) -> super::Reply {
    let port = crate::proxy::endpoint(proxy)?.port();
    db.call(move |c| {
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        empty(&tx)?;
        tx.execute(
            "INSERT INTO login_pending(slot,attempt,port) VALUES(1,?,?)",
            params![attempt, port],
        )?;
        tx.commit()?;
        Ok(())
    })
    .map_err(|_| "无法保存登记进度，未提交授权")
}

fn valid_binding(user: i64, binding: &str) -> bool {
    user > 0 && binding.len() == 64 && binding.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn verified(
    db: &Store,
    attempt: String,
    user: i64,
    binding: String,
    stage: &Profile,
) -> super::Reply {
    if !valid_binding(user, &binding) {
        return Err("账号绑定无效");
    }
    let digest = stage
        .session_digest()
        .map_err(|_| "无法检查授权文件")?
        .ok_or("未找到本次授权文件")?;
    db.call(move |c| {
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        empty(&tx)?;
        if tx.execute(
            "UPDATE login_pending SET user=?,binding=?,digest=? WHERE attempt=? AND user IS NULL",
            params![user, binding, digest, attempt],
        )? != 1
        {
            return Err(Error::WrongAccount);
        }
        tx.commit()?;
        Ok(())
    })
    .map_err(|_| "授权已保存，但账号登记失败")
}

fn write_port(c: &Connection, user: i64, port: u16) -> Result<()> {
    c.execute("INSERT INTO account_proxy(account,port) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET port=excluded.port",params![user,port])?;
    Ok(())
}

fn activate(tx: &Connection, user: i64, binding: String, port: u16) -> Result<()> {
    empty(tx)?;
    if !valid_binding(user, &binding) {
        return Err(Error::WrongAccount);
    }
    tx.execute(
        "INSERT INTO accounts VALUES(?,?) ON CONFLICT(id) DO UPDATE SET binding=excluded.binding",
        params![user, binding],
    )?;
    tx.execute("DELETE FROM signed_out WHERE account=?", [user])?;
    write_port(tx, user, port)
}

// Hold both the profile lease and SQLite's writer lock over the no-clobber move.
// The committed digest lets a restart recognize an already completed move.
pub(super) fn complete(db: &Store, slot: Profile, attempt: String) -> super::Reply {
    let stage = db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (user, binding, digest, port): (i64, String, Vec<u8>, u16) = tx.query_row(
                "SELECT user,binding,digest,port FROM login_pending WHERE attempt=?",
                [&attempt],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            activate(&tx, user, binding, port)?;
            let stage = slot
                .login_stage(&attempt, false)
                .map_err(|_| Error::WrongAccount)?;
            slot.install_session(&stage, &digest)
                .map_err(|_| Error::WrongAccount)?;
            tx.execute("DELETE FROM login_pending WHERE attempt=?", [attempt])?;
            tx.commit()?;
            Ok(stage)
        })
        .map_err(|_| "账号登记未完成，请解除文件占用后重试。不会覆盖已有授权。")?;
    stage.tidy_stage();
    Ok(())
}

fn pending(db: &Store) -> std::result::Result<Option<String>, &'static str> {
    db.call(|c| {
        schema(c)?;
        Ok(
            c.query_row("SELECT attempt FROM login_pending WHERE slot=1", [], |r| {
                r.get(0)
            })
            .optional()?,
        )
    })
    .map_err(|_| "无法读取本机登记状态")
}

// A lost or changed staging file cannot be bound to the saved identity. Keep
// the metadata for a retry, and never offer to discard a recoverable session.
fn unmatched(c: &Connection, slot: &Profile, attempt: &str) -> Result<bool> {
    empty(c)?;
    let digest: Option<Vec<u8>> = c.query_row(
        "SELECT digest FROM login_pending WHERE attempt=?",
        [attempt],
        |r| r.get(0),
    )?;
    let Some(digest) = digest else {
        return Ok(true);
    };
    if slot
        .session_digest()
        .map_err(|_| Error::WrongAccount)?
        .is_some()
    {
        return Ok(false);
    }
    let stage = slot
        .login_stage(attempt, false)
        .map_err(|_| Error::WrongAccount)?;
    match stage.session_digest() {
        Ok(saved) => Ok(saved != Some(digest)),
        // A missing or truncated staging key makes the pair unrecoverable,
        // but still requires explicit confirmation before discarding it.
        #[cfg(unix)]
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
            ) =>
        {
            Ok(true)
        }
        Err(_) => Err(Error::WrongAccount),
    }
}

fn state(data: &Path) -> std::result::Result<Value, &'static str> {
    let path = data.join("tasks.db");
    if !path.try_exists().map_err(|_| "无法检查数据库")? {
        return Ok(json!({"user":null,"proxy":crate::proxy::DEFAULT_PROXY,"pending":false}));
    }
    let db = Store::open(&path).map_err(|_| "数据库不可用")?;
    let mut unfinished = false;
    if let Some(attempt) = pending(&db)? {
        let slot =
            Profile::acquire(data, NonZeroU64::MIN).map_err(|_| "账号正在使用，请稍后重新检查")?;
        let (slot, attempt, unmatched) = db
            .call(move |c| {
                let unmatched = unmatched(c, &slot, &attempt)?;
                Ok((slot, attempt, unmatched))
            })
            .map_err(|_| "登记或文件状态异常，未清理任何授权")?;
        if unmatched {
            unfinished = true;
        } else {
            complete(&db, slot, attempt)?;
        }
    }
    db.call(move |c| {
        let tx = c.transaction()?;
        let owner:Option<(i64,Option<i64>)> = tx.query_row(
            "SELECT a.id,p.port FROM active_accounts a LEFT JOIN account_proxy p ON a.id=p.account", [],
            |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        if tx.query_row("SELECT count(*)>1 FROM active_accounts",[],|r| r.get::<_,bool>(0))? {
            return Err(Error::WrongAccount);
        }
        let proxy = match owner.and_then(|(_, port)| port) {
            None => crate::proxy::DEFAULT_PROXY.to_owned(),
            Some(port @ 1..=65535) => format!("127.0.0.1:{port}"),
            Some(_) => return Err(Error::WrongAccount),
        };
        Ok(json!({"user":owner.map(|(u,_)|u.to_string()),"proxy":proxy,"pending":unfinished && owner.is_none()}))
    }).map_err(|_| "无法确认账号与代理，请重新检查")
}

#[tauri::command]
pub async fn login_state(app: tauri::AppHandle) -> std::result::Result<Value, &'static str> {
    tauri::async_runtime::spawn_blocking(move || state(&crate::workspace::data_dir(&app)?))
        .await
        .map_err(|_| "读取账号状态失败")?
}

fn discard(db: &Store, slot: Profile, attempt: String) -> super::Reply {
    let stage = db
        .call(move |c| {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !unmatched(&tx, &slot, &attempt)?
                || tx.execute("DELETE FROM login_pending WHERE attempt=?", [&attempt])? != 1
            {
                return Err(Error::WrongAccount);
            }
            let stage = slot
                .login_stage(&attempt, false)
                .map_err(|_| Error::WrongAccount)?;
            stage.forget_login().map_err(|_| Error::WrongAccount)?;
            tx.commit()?;
            Ok(stage)
        })
        .map_err(|_| "清理未完成，请检查账号状态与文件占用后重试")?;
    stage.tidy_stage();
    Ok(())
}

#[tauri::command]
pub async fn discard_login(app: tauri::AppHandle) -> std::result::Result<bool, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = crate::workspace::data_dir(&app)?;
        let db = Store::open(&data.join("tasks.db")).map_err(|_| "数据库不可用")?;
        let Some(attempt) = pending(&db)? else {return Err("登记状态已变化，请重新检查")};
        if !app.dialog().message("清理本次未完成登记的本机授权并重新登录？\n不影响已登记账号、媒体或任务。不会撤销 Telegram 服务端会话。")
            .title("确认清理未完成的登记").buttons(MessageDialogButtons::OkCancel).blocking_show(){return Ok(false)}
        let _handoff = crate::links::browse::begin_handoff()?;
        let slot = Profile::acquire(&data,NonZeroU64::MIN).map_err(|_| "账号正在使用，请稍后重试")?;
        discard(&db,slot,attempt)?;
        Ok(true)
    }).await.map_err(|_| "清理登记线程异常")?
}

fn update_proxy(
    db: &Store,
    account: String,
    proxy: &str,
) -> std::result::Result<String, &'static str> {
    let endpoint = crate::proxy::endpoint(proxy)?;
    db.call(move |c| {
        schema(c)?;
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user: i64 = tx.query_row(
            "SELECT id FROM active_accounts WHERE (SELECT count(*) FROM active_accounts)=1",
            [],
            |r| r.get(0),
        )?;
        if user.to_string() != account {
            return Err(Error::WrongAccount);
        }
        write_port(&tx, user, endpoint.port())?;
        tx.commit()?;
        Ok(endpoint.to_string())
    })
    .map_err(|_| "未能保存代理，请核对当前账号")
}

#[tauri::command]
pub async fn save_proxy(
    app: tauri::AppHandle,
    account: String,
    proxy: String,
) -> std::result::Result<String, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = crate::workspace::data_dir(&app)?;
        let db = Store::open(&data.join("tasks.db")).map_err(|_| "数据库不可用")?;
        let saved = update_proxy(&db, account, &proxy)?;
        crate::links::browse::release_browse();
        crate::links::discovery::watch::stop_all();
        Ok(saved)
    })
    .await
    .map_err(|_| "保存代理线程异常")?
}

fn deactivate(db: &Store, user: i64) -> Result<()> {
    db.call(move|c|{
        let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if tx.execute("INSERT INTO signed_out SELECT id,1 FROM active_accounts WHERE id=? AND (SELECT count(*) FROM active_accounts)=1",[user])?!=1{return Err(Error::WrongAccount)}
        tx.execute("UPDATE subscriptions SET paused=1,revision=revision+1 WHERE account=?",[user])?;
        tx.execute("DELETE FROM bot_tokens WHERE account=?",[user])?;
        tx.commit()?;Ok(())
    })
}
fn finish(db: &Store, profile: &Profile) -> super::Reply {
    let pending=db.call(|c|Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM signed_out WHERE pending=1) AND NOT EXISTS(SELECT 1 FROM active_accounts)",[],|r|r.get::<_,bool>(0))?)).map_err(|_|"检查注销状态失败")?;
    if pending {
        profile
            .forget_login()
            .map_err(|_| "本机授权清理失败，请检查文件占用后重启")?;
        db.call(|c| {
            c.execute("UPDATE signed_out SET pending=0 WHERE pending=1", [])?;
            Ok(())
        })
        .map_err(|_| "注销登记未完成，请重启")?;
    }
    Ok(())
}
fn recover(data: &Path) -> super::Reply {
    let path = data.join("tasks.db");
    if !path.try_exists().map_err(|_| "无法检查数据库")? {
        return Ok(());
    }
    let db = Store::open(&path).map_err(|_| "数据库不可用")?;
    if db
        .call(|c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM signed_out WHERE pending=1)",
                [],
                |r| r.get::<_, bool>(0),
            )?)
        })
        .map_err(|_| "注销状态不可用")?
    {
        let slot = Profile::acquire(data, NonZeroU64::MIN).map_err(|_| "账号目录不可用")?;
        finish(&db, &slot)?;
    }
    Ok(())
}
pub fn recover_logout(app: &tauri::AppHandle) -> super::Reply {
    recover(&crate::workspace::data_dir(app)?)
}

#[tauri::command]
pub async fn logout_local(
    app: tauri::AppHandle,
    account: String,
) -> std::result::Result<bool, &'static str> {
    tauri::async_runtime::spawn_blocking(move||{
        let data=crate::workspace::data_dir(&app)?;
        let db=Store::open(&data.join("tasks.db")).map_err(|_|"数据库不可用")?;
        let (user,_)=db.owner().map_err(|_|"账号不明确")?.ok_or("未登录")?;
        if user.to_string()!=account{return Err("账号已改变，请刷新")}
        if !app.dialog().message(format!("注销本机账号 {user} 并退出应用？\n清除本应用登录及保存的 Bot 令牌，暂停订阅。保留媒体和任务记录。\n重新打开后可登录其他账号。此操作不撤销 Telegram 服务端会话。"))
            .title("确认本机注销").buttons(MessageDialogButtons::OkCancel).blocking_show(){return Ok(false)}
        let _handoff = crate::links::browse::begin_handoff()?;
        let slot=Profile::acquire(&data,NonZeroU64::MIN).map_err(|_|"账号正被使用，请先停止下载和同步")?;
        deactivate(&db,user as i64).map_err(|_|"注销未提交，请核对账号")?;
        if let Err(message)=finish(&db,&slot){app.dialog().message(message).title("下次启动将重试清理").blocking_show();}
        app.exit(0);
        Ok(true)
    }).await.map_err(|_|"注销线程异常")?
}

#[test]
fn logout_switch_restart_and_rebind() {
    fn activate(db: &Store, user: i64, binding: String) -> Result<()> {
        db.call(move |c| {
            schema(c)?;
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            super::logout::activate(&tx, user, binding, 1234)?;
            tx.commit()?;
            Ok(())
        })
    }
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path();
    let path = data.join("tasks.db");
    let db = Store::open(&path).unwrap();
    activate(&db, 42, "a".repeat(64)).unwrap();
    let profile = Profile::acquire(data, NonZeroU64::MIN).unwrap();
    let dir = data.join("engine-v1/1/.telegram_media_downloader/default");
    let files = [
        crate::profile::SESSION,
        #[cfg(unix)]
        "profile.key",
        "grammers-peers.dpapi",
        "grammers-media.dpapi",
        "grammers-salts.dpapi",
        ".preview-v1-1ff",
    ];
    let blocks = dir.join(".preview-v2");
    use std::fs;
    fs::create_dir(&blocks).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&blocks, fs::Permissions::from_mode(0o700)).unwrap();
    }
    tests::write(blocks.join("a".repeat(64)), b"sealed");
    tests::write(
        blocks.join(format!("{}.pending", "b".repeat(64))),
        b"pending",
    );
    for file in files.into_iter().chain(["grammers-cooldown-ms", "unknown"]) {
        tests::write(dir.join(file), b"fixture");
    }
    db.call(|c|{c.execute_batch("INSERT INTO bot_tokens VALUES(42,x'01'); INSERT INTO subscriptions(account,peer,root,options) VALUES(42,-1,'root','{}'); INSERT INTO tasks(account,peer,message,media,bytes) VALUES(42,-1,1,'photo:1',3);")?;Ok(())}).unwrap();
    assert!(deactivate(&db, 7).is_err());
    assert!(activate(&db, 7, "b".repeat(64)).is_err());
    deactivate(&db, 42).unwrap();
    assert_eq!(db.owner().unwrap(), None);
    assert!(require_empty(&db).is_err());
    assert!(recover(data).is_err());
    drop(profile);
    drop(db);
    recover(data).unwrap();
    recover(data).unwrap();
    assert!(!blocks.exists());
    for file in files {
        assert!(!dir.join(file).exists(), "{file}");
    }
    assert!(dir.join("unknown").exists());
    assert!(dir.join("grammers-cooldown-ms").exists());
    let db = Store::open(&path).unwrap();
    require_empty(&db).unwrap();
    activate(&db, 7, "b".repeat(64)).unwrap();
    assert_eq!(db.owner().unwrap(), Some((7, "b".repeat(64))));
    assert_eq!(db.task_count(7).unwrap(), 0);
    deactivate(&db, 7).unwrap();
    recover(data).unwrap();
    activate(&db, 42, "c".repeat(64)).unwrap();
    assert_eq!(db.owner().unwrap(), Some((42, "c".repeat(64))));
    assert_eq!(db.task_count(42).unwrap(), 1);
    assert!(db.call(|c|Ok(c.query_row("SELECT paused=1 AND NOT EXISTS(SELECT 1 FROM bot_tokens) FROM subscriptions WHERE account=42",[],|r|r.get::<_,bool>(0))?)).unwrap());
}

#[cfg(test)]
mod tests;
