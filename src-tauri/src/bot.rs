#[cfg(test)]
mod tests;
use crate::{
    links::download::context,
    storage::{
        Store,
        bot::{Pending, vault::Token},
    },
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use teloxide::{payloads::GetUpdatesSetters, prelude::*, types::AllowedUpdate};
use tokio::sync::{Mutex, watch};

type Result<T> = std::result::Result<T, &'static str>;
#[derive(Default)]
pub struct Service(Mutex<Option<Session>>);
mod notices;
impl Session {
    async fn stop(mut self) -> Result<()> {
        self.task.abort();
        let _ = (&mut self.task).await;
        notices::clear(&self.db)
    }
}
struct Session {
    db: Arc<Store>,
    task: tokio::task::JoinHandle<()>,
    status: watch::Receiver<String>,
    proxy: String,
    root: String,
    quality: watch::Sender<String>,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.task.abort();
    }
}
fn client(proxy: &str, token: &Token) -> Result<Bot> {
    let addr = crate::proxy::endpoint(proxy)?;
    let tunnel = reqwest::Proxy::all(format!("socks5h://{addr}")).map_err(|_| "代理无效")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(tunnel)
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(40))
        .build()
        .map_err(|_| "代理客户端不可用")?;
    Ok(Bot::with_client(token.expose(), client))
}
fn delay(err: &teloxide::RequestError, attempt: &mut usize) -> u64 {
    if let teloxide::RequestError::RetryAfter(d) = err {
        return d.duration().as_secs().max(1);
    }
    let seconds = [2, 5, 15, 60][*attempt];
    *attempt = (*attempt + 1).min(3);
    seconds
}
use crate::links::remote;

// Aborting a poll task does not cancel an already running spawn_blocking.
// Keep serialization and completion inside the worker across stop/restart.
static EXECUTION: Mutex<()> = Mutex::const_new(());
async fn dispatch(
    db: Arc<Store>,
    owner: i64,
    bot: i64,
    root: String,
    value: Value,
    quality: String,
    run: impl FnOnce(remote::Command, Pending) -> remote::Outcome<String> + Send + 'static,
) -> crate::storage::Result<Option<String>> {
    let guard = EXECUTION.lock().await;
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let command =
            crate::storage::bot::owner_text(owner, &value).and_then(remote::parse_command);
        let Some(command) = command else {
            return db.bot_update(owner, bot, root, value);
        };
        let Some(pending) = db.prepare_remote(owner, bot, &root, &value, quality)? else {
            return Ok(None);
        };
        let reply = match run(command, pending.clone()) {
            Ok(reply) => reply,
            Err(remote::Failure::Reply(message)) => message.into(),
            Err(remote::Failure::Retry(error)) => return Err(error),
        };
        db.finish_remote(pending)?;
        Ok(Some(reply))
    })
    .await
    .map_err(|_| crate::storage::Error::Closed)?
}

async fn poll(
    bot: Bot,
    db: Arc<Store>,
    owner: i64,
    root: String,
    status: watch::Sender<String>,
    quality: watch::Receiver<String>,
    execute: impl Fn(remote::Command, Pending) -> remote::Outcome<String> + Clone + Send + 'static,
) {
    let mut offset = 0;
    let mut attempt = 0;
    // The identity request is counted once per session.
    let mut identity = None;
    loop {
        let result = async {
            let id = match identity {
                Some(id) => id,
                None => {
                    let id = measured(bot.get_me()).await?.id.0 as i64;
                    identity = Some(id);
                    id
                }
            };
            status.send_replace("已连接 · 等待本人私聊".into());
            let updates = measured(
                bot.get_updates()
                    .allowed_updates([AllowedUpdate::Message])
                    .offset(offset)
                    .timeout(25),
            )
            .await?;
            attempt = 0;
            for update in updates {
                let next = update.id.as_offset();
                let value = serde_json::to_value(update).unwrap_or(Value::Null);
                let selected = quality.borrow().clone();
                let reply = match dispatch(
                    db.clone(),
                    owner,
                    id,
                    root.clone(),
                    value,
                    selected,
                    execute.clone(),
                )
                .await
                {
                    Ok(reply) => reply,
                    Err(crate::storage::Error::StalePage) => {
                        status.send_replace(
                            "待处理命令与当前目录不符，请恢复原目录并重启 Bot".into(),
                        );
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        break;
                    }
                    Err(_) => {
                        status.send_replace("下载服务不可用 · 5 秒后重试".into());
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        break;
                    }
                };
                // Only the next getUpdates acknowledges this id. A crash or a
                // failed commit before here leaves it available for redelivery.
                offset = next;
                if let Some(text) = reply {
                    measured(bot.send_message(ChatId(owner), text)).await?;
                }
            }
            Ok::<_, teloxide::RequestError>(())
        }
        .await;
        if let Err(e) = result {
            crate::journal::Event::BotRetry.status(false);
            let wait = delay(&e, &mut attempt);
            status.send_replace(format!("请求失败 · {wait} 秒后重试，请检查代理和令牌"));
            tokio::time::sleep(Duration::from_secs(wait)).await;
        }
    }
}

// Teloxide owns its HTTPS socket. Count successful logical JSON payloads
// without retaining their contents; headers/TLS are not included here.
async fn measured<R>(request: R) -> std::result::Result<teloxide::requests::Output<R>, R::Err>
where
    R: teloxide::requests::Request,
    R::Payload: serde::Serialize,
    teloxide::requests::Output<R>: serde::Serialize,
{
    fn size(value: &impl serde::Serialize) -> u64 {
        struct Count(u64);
        impl std::io::Write for Count {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.0 += data.len() as u64;
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut count = Count(0);
        serde_json::to_writer(&mut count, value).map_or(0, |_| count.0)
    }
    let tx = size(request.payload_ref());
    let reply = request.await?;
    crate::network::add(size(&reply), tx);
    Ok(reply)
}
#[tauri::command]
pub async fn bot_control(
    app: tauri::AppHandle,
    service: tauri::State<'_, Service>,
    action: String,
    proxy: String,
    token: Option<String>,
    download_quality: Option<String>,
) -> Result<Value> {
    let mut slot = service.0.lock().await;
    if action == "quality" {
        let quality = remote::quality(download_quality.ok_or("缺少下载画质")?)?;
        if let Some(session) = slot.as_ref() {
            session.quality.send_replace(quality);
        }
        return Ok(json!({"running":slot.is_some(),"status":"下载画质已更新"}));
    }
    if action == "stop" {
        if let Some(session) = slot.take() {
            session.stop().await?;
        }
        return Ok(json!({"running":false,"status":"已关闭"}));
    }
    if let Some(s) = slot.as_ref() {
        if action != "status" {
            return Err("请先关闭 Bot");
        }
        return Ok(
            json!({"running":true,"status":s.status.borrow().clone(),"proxy":s.proxy,"root":s.root}),
        );
    }
    if action == "status" {
        return Ok(json!({"running":false,"status":"已关闭"}));
    }
    let (db, user, root) = context(&app)?;
    let status = match action.as_str() {
        "save" => {
            let key = Token::parse(token.ok_or("请输入令牌")?)
                .map_err(|_| "格式错误：冒号前应为数字 ID，后接令牌密钥")?;
            db.save_bot_token(user, key).map_err(|_| "加密保存失败")?;
            "令牌已加密保存"
        }
        "forget" => {
            db.forget_bot_token(user).map_err(|_| "删除失败")?;
            "已删除令牌"
        }
        "start" => {
            // The same local preference as desktop downloads is supplied on
            // every start. Never reuse another session's last setting.
            let (quality, selected) = watch::channel(remote::quality(
                download_quality.unwrap_or_else(|| "original".into()),
            )?);
            let key = db
                .load_bot_token(user)
                .map_err(|_| "令牌无法解密")?
                .ok_or("请先保存令牌")?;
            let bot = client(&proxy, &key)?;
            let (tx, rx) = watch::channel("正在连接".into());
            let args = (db.clone(), root.clone(), proxy.clone());
            notices::start(&db, user, root.clone())?;
            let session_db = db.clone();
            let session_root = root.clone();
            let task = tokio::spawn(async move {
                let polling = poll(
                    bot.clone(),
                    session_db.clone(),
                    user,
                    session_root,
                    tx,
                    selected,
                    move |cmd, pending| {
                        remote::run(
                            app.clone(),
                            args.0.clone(),
                            user,
                            args.1.clone(),
                            args.2.clone(),
                            cmd,
                            pending,
                        )
                    },
                );
                tokio::join!(polling, notices::deliver(bot, session_db, user));
            });
            *slot = Some(Session {
                task,
                db,
                status: rx,
                proxy,
                root,
                quality,
            });
            "正在连接"
        }
        _ => return Err("不支持的操作"),
    };
    Ok(json!({"running":slot.is_some(),"status":status}))
}
