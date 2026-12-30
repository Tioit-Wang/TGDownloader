pub mod logout;
use crate::{ipc::Process, profile::Profile, storage::Store, workspace};
pub use logout::recover_logout;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::ChildStdin,
    sync::Mutex,
};
use tauri::{Manager, ipc::Channel};

#[derive(Default)]
pub struct Login(Mutex<Option<ChildStdin>>);
type Reply = Result<(), &'static str>;
fn send(input: &mut ChildStdin, value: Value) -> Reply {
    writeln!(input, "{value}").map_err(|_| "登录通道已关闭")
}
fn frame(api: i32, hash: String, phone: String, proxy: &str) -> Result<Value, &'static str> {
    let endpoint = crate::proxy::endpoint(proxy)?;
    if api <= 0 || hash.len() != 32 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("请检查 API ID 与 Hash");
    }
    let method = if phone.is_empty() { "qr" } else { "phone" };
    Ok(
        json!({"api_id":api,"api_hash":hash,"method":method,"phone":phone,"proxy":{"scheme":"socks5","hostname":endpoint.ip().to_string(),"port":endpoint.port()}}),
    )
}
#[tauri::command]
pub fn answer_login(state: tauri::State<'_, Login>, action: String, value: String) -> Reply {
    let mut active = state.0.lock().map_err(|_| "登录状态异常")?;
    if action == "cancel" {
        active.take();
        return Ok(());
    }
    if !matches!(action.as_str(), "code" | "password") || value.is_empty() || value.len() > 1024 {
        return Err("请检查输入");
    }
    send(
        active.as_mut().ok_or("登录已结束")?,
        json!({"action":action,"value":value}),
    )
}
pub(crate) fn executable() -> Result<PathBuf, &'static str> {
    let exe = std::env::current_exe().map_err(|_| "程序路径不可用")?;
    engine_for(&exe, cfg!(debug_assertions))
}
fn engine_for(exe: &std::path::Path, debug: bool) -> Result<PathBuf, &'static str> {
    let folder = exe.parent().ok_or("程序路径不可用")?;
    let name = format!("tdl-rust{}", std::env::consts::EXE_SUFFIX);
    if debug {
        return Ok(folder.join("../engine/debug").join(name));
    }
    Ok(folder.join(name))
}
#[tauri::command]
pub async fn begin_login(
    app: tauri::AppHandle,
    api: i32,
    hash: String,
    phone: String,
    proxy: String,
    events: Channel<Value>,
) -> Reply {
    let mut hello = Some(frame(api, hash, phone, &proxy)?);
    tauri::async_runtime::spawn_blocking(move || {
        let data = workspace::data_dir(&app)?;
        let slot = crate::links::browse::standalone(|| {
            Profile::acquire(&data, std::num::NonZeroU64::MIN).map_err(|_| "账号目录被占用或不可用")
        })?;
        let db = Store::open(&data.join("tasks.db")).map_err(|_| "数据库不可用")?;
        logout::require_empty(&db)?;
        if !slot.login_available().map_err(|_| "无法检查已有授权")? {
            return Err("已有本机授权，未覆盖现有会话");
        }
        let attempt = format!(
            "{:016x}{:016x}",
            getrandom::u64().map_err(|_| "无法创建登记编号")?,
            getrandom::u64().map_err(|_| "无法创建登记编号")?
        );
        let exe = executable()?;
        let stage = slot
            .login_stage(&attempt, true)
            .map_err(|_| "无法创建独立授权目录")?;
        let mut prepared = false;
        let child = stage.login(&exe).map_err(|_| {
            stage.tidy_stage();
            "无法启动引擎，请先构建扩展引擎"
        })?;
        let mut process = Process::new(child).map_err(|_| {
            stage.tidy_stage();
            "无法托管引擎"
        })?;
        let child = &mut process.0;
        let state = app.state::<Login>();
        let result = (|| {
            let output = child.stdout.take().ok_or("无法打开登录通道")?;
            *state.0.lock().map_err(|_| "登录状态异常")? = child.stdin.take();
            let mut reader = BufReader::new(output);
            loop {
                let mut line = Vec::new();
                (&mut reader)
                    .take(65536)
                    .read_until(b'\n', &mut line)
                    .map_err(|_| "登录引擎已断开")?;
                if line.last() != Some(&b'\n') {
                    return Err("登录引擎已断开");
                }
                let msg: Value = serde_json::from_slice(&line).map_err(|_| "登录事件格式异常")?;
                match msg["event"].as_str() {
                    Some("login" | "authorized") => {
                        let mut active = state.0.lock().map_err(|_| "登录状态异常")?;
                        let input = active.as_mut().ok_or("已取消登录")?;
                        let response = if msg["event"] == "login" {
                            hello.take().ok_or("重复登录事件")?
                        } else {
                            if hello.is_some() || prepared {
                                return Err("授权事件顺序异常");
                            }
                            logout::prepare(&db, attempt.clone(), &proxy)?;
                            prepared = true;
                            json!({"action":"commit"})
                        };
                        send(input, response)?;
                    }
                    Some("qr" | "code" | "password" | "flood") => {
                        events.send(msg).map_err(|_| "窗口已关闭")?
                    }
                    Some("saved") if prepared && msg["ok"] == true => {
                        let user = msg["user"]
                            .as_str()
                            .and_then(|u| u.parse::<i64>().ok())
                            .ok_or("身份缺失")?;
                        let binding = msg["binding"].as_str().ok_or("账号绑定缺失")?;
                        return Ok((user, binding.to_owned()));
                    }
                    _ => {
                        return Err(match msg["error"].as_str() {
                            Some("profile_exists") => "已有本机授权，未覆盖现有会话",
                            Some("cancelled") => "已取消登录",
                            Some("invalid_login") => "请检查手机号及应用凭据",
                            Some("login_timeout") => "授权超时，请重试",
                            _ => "登录未完成，请检查代理或账号状态",
                        });
                    }
                }
            }
        })();
        if let Ok(mut input) = state.0.lock() {
            input.take();
        }
        if result.is_ok() && !child.wait().is_ok_and(|status| status.success()) {
            return Err("登录引擎异常退出，未登记授权");
        }
        // Reap the engine before profile inspection, including malformed replies.
        drop(process);
        if !prepared {
            stage.tidy_stage();
        }
        let (user, binding) = result?;
        logout::verified(&db, attempt.clone(), user, binding, &stage)?;
        logout::complete(&db, slot, attempt)?;
        events
            .send(json!({"event":"saved","user":user.to_string()}))
            .map_err(|_| "窗口已关闭")
    })
    .await
    .map_err(|_| "登录线程异常")?
    .inspect(|_| crate::journal::Event::Login.status(true))
    .inspect_err(|_| crate::journal::Event::Login.status(false))
}
#[test]
fn mandatory_proxy() {
    for bad in ["direct", "0.0.0.0:7890", "127.0.0.1:0"] {
        assert!(frame(1, "a".repeat(32), String::new(), bad).is_err());
    }
    let m = frame(1, "a".repeat(32), String::new(), " \t").unwrap();
    assert_eq!(
        m["proxy"],
        json!({"scheme":"socks5","hostname":"127.0.0.1","port":7890})
    );
    assert_eq!(m["method"], "qr");
    let custom = frame(1, "a".repeat(32), String::new(), "127.0.0.1:1080").unwrap();
    assert_eq!(custom["proxy"]["port"], 1080);
}

#[test]
fn engine_layout() {
    let exe = std::path::Path::new("target/debug/tg-downloader");
    let name = if cfg!(windows) {
        "tdl-rust.exe"
    } else {
        "tdl-rust"
    };
    assert_eq!(
        engine_for(exe, true).unwrap(),
        PathBuf::from("target/debug/../engine/debug").join(name)
    );
    assert_eq!(
        engine_for(exe, false).unwrap(),
        PathBuf::from("target/debug").join(name)
    );
}
