use super::*;
use crate::storage::{Store, subscriptions::Change};

fn rules(input: &Value) -> Result<Value> {
    let mut options = input["options"].clone();
    let map = options.as_object_mut().ok_or("缺少订阅规则")?;
    map.retain(|key, _| {
        matches!(
            key.as_str(),
            "mode"
                | "ascending"
                | "layout"
                | "downloadQuality"
                | "formats"
                | "minBytes"
                | "maxBytes"
                | "start"
                | "end"
                | "count"
                | "confirmAll"
        )
    });
    if options.to_string().len() > 4096
        || options
            .as_object()
            .unwrap()
            .iter()
            .any(|(key, value)| match key.as_str() {
                "mode" | "layout" | "downloadQuality" => !value.is_string(),
                "ascending" | "confirmAll" => !value.is_boolean(),
                "formats" => !value.is_array(),
                _ => !value.is_u64(),
            })
    {
        return Err("订阅规则无效");
    }
    Range::parse(&options)?;
    media_filter(&options)?;
    Ok(options)
}

fn manage(db: &Store, user: i64, root: String, input: Value) -> Result<Vec<Value>> {
    let action = input["action"].as_str().ok_or("缺少订阅操作")?;
    if action == "schedule" {
        let id = input["id"].as_i64().ok_or("请选择订阅")?;
        let revision = input["revision"].as_i64().ok_or("缺少版本")?;
        let mode = input["mode"].as_str().ok_or("请选择触发方式")?;
        let plan = if mode == "manual" {
            None
        } else {
            if input["confirmed"] != true {
                return Err("请确认允许自动联网同步");
            }
            Some(crate::storage::schedule::Schedule {
                mode: mode.into(),
                value: input["value"].as_i64().ok_or("时间设置无效")?,
                proxy: match &input["proxy"] {
                    Value::Null => crate::proxy::DEFAULT_PROXY.into(),
                    Value::String(address) => address.clone(),
                    _ => return Err("代理地址无效"),
                },
            })
        };
        db.set_schedule(user, id, revision, plan, clock()?, launch())
            .map_err(|_| "请检查时间、代理及订阅版本，运行期间无法修改")?;
        return db.subscriptions(user).map_err(|_| "读取订阅失败");
    }
    match action {
        "list" => (),
        "add" => {
            let peer = input["peer"]
                .as_str()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|n| *n < 0)
                .ok_or("请选择单个群组")?;
            db.add_subscription(user, peer, root, rules(&input)?)
                .map_err(|_| "订阅已存在或保存失败")?;
        }
        _ => {
            let id = input["id"].as_i64().ok_or("请选择订阅")?;
            let revision = input["revision"].as_i64().ok_or("缺少订阅版本")?;
            let change = match action {
                "replace" => Change::Replace {
                    root,
                    options: rules(&input)?,
                },
                "pause" | "resume" => Change::Pause(action == "pause"),
                "delete" if input["confirmed"] == true => Change::Delete,
                _ => return Err("订阅操作无效或尚未确认"),
            };
            db.change_subscription(user, id, revision, change)
                .map_err(|_| "订阅正在运行或已改变，请刷新")?;
        }
    }
    db.subscriptions(user).map_err(|_| "读取订阅失败")
}

#[tauri::command]
pub async fn subscription_action(app: tauri::AppHandle, input: Value) -> Result<Vec<Value>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, user, root) = download::context(&app)?;
        manage(&db, user, root, input)
    })
    .await
    .map_err(|_| "订阅操作异常")?
}

#[test]
fn desktop_subscription_uses_saved_root_and_validated_rules() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("tasks.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let mut input = json!({"action":"add","peer":"-11","options":{"mode":"all","ascending":false,"layout":"{group}/{file}","formats":["jpg"],"minBytes":0,"maxBytes":100,"root":"ignored"}});
    assert!(manage(&db, 1, "chosen".into(), input.clone()).is_err());
    input["options"]["confirmAll"] = json!(true);
    for bad in [json!(720), json!("unsupported")] {
        input["options"]["downloadQuality"] = bad;
        assert!(rules(&input).is_err());
    }
    input["options"]["downloadQuality"] = json!("720");
    let rows = manage(&db, 1, "chosen".into(), input).unwrap();
    assert_eq!(rows[0]["root"], "chosen");
    assert_eq!(rows[0]["options"]["downloadQuality"], "720");
    assert!(rows[0]["options"].get("root").is_none());
    let mut action = json!({"action":"delete","id":rows[0]["id"],"revision":1});
    assert!(manage(&db, 1, "chosen".into(), action.clone()).is_err());
    action["confirmed"] = json!(true);
    assert!(manage(&db, 1, "chosen".into(), action).unwrap().is_empty());
}

#[test]
fn schedule_opt_in_and_disable() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let id = db
        .add_subscription(1, -10, "root".into(), json!({"mode":"incremental"}))
        .unwrap();
    let mut input = json!({"action":"schedule","id":id,"revision":1,"mode":"startup","value":0});
    assert!(manage(&db, 1, "root".into(), input.clone()).is_err());
    input["confirmed"] = json!(true);
    let rows = manage(&db, 1, "root".into(), input.clone()).unwrap();
    assert_eq!(rows[0]["schedule"]["mode"], "startup");
    assert_eq!(rows[0]["schedule"]["proxy"], "127.0.0.1:7890");
    assert!(
        db.claim_due(1, clock().unwrap(), launch())
            .unwrap()
            .is_none()
    );
    input["revision"] = json!(2);
    input["mode"] = json!("manual");
    assert!(manage(&db, 1, "root".into(), input).unwrap()[0]["schedule"].is_null());
    assert!(
        db.claim_due(1, clock().unwrap(), "next".into())
            .unwrap()
            .is_none()
    );
}
