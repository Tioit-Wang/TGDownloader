use super::*;
use crate::storage::volume::{LOW, UNKNOWN};

const INVALID: &str = "下载凭证无效";

fn valid(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn request(row: &Value, lookup: Option<&str>) -> Result<Value> {
    let mut item = json!({"peer":row["peer"],"message_id":row["message_id"],
        "media_id":row["media_id"],"size":row["size"],"path":row["path"]});
    if lookup.is_none() && row.get("delivery_token").is_none() {
        item["method"] = json!("download");
        return Ok(item);
    }
    let token = lookup
        .or_else(|| row["delivery_token"].as_str())
        .filter(|s| valid(s))
        .ok_or(INVALID)?;
    Ok(
        json!({"method":"download","item":item,"delivery_token":token,"proof_only":lookup.is_some()}),
    )
}

fn publication(row: &Value, token: &str, reply: Value) -> Result<Option<Value>> {
    if reply.is_null() {
        return Ok(None);
    }
    if reply["published_v1"] != token
        || reply["reused_bytes"] != 0
        || reply["bytes"] != row["size"]
        || !reply["bytes"].as_i64().is_some_and(|n| n > 0)
        || !reply["sha256"].as_str().is_some_and(valid)
        || reply.as_object().map(|o| o.len()) != Some(4)
    {
        return Err(INVALID);
    }
    Ok(Some(
        json!({"bytes":reply["bytes"],"sha256":reply["sha256"],"reused_bytes":0}),
    ))
}

pub(in crate::links::download) fn published(
    worker: &mut Worker,
    row: &Value,
    token: &str,
) -> Result<Option<Value>> {
    let id = worker
        .send(request(row, Some(token))?, Duration::from_secs(86400))
        .map_err(ipc_failure)?;
    let event = worker.receive().map_err(ipc_failure)?;
    if event.id != id || event.kind != Kind::Result {
        return Err("查询发布凭证失败");
    }
    publication(row, token, event.data)
}

pub(super) fn terminal(
    row: &Value,
    reply: Value,
    stopped: Option<&'static str>,
    settle: impl FnOnce(i64),
) -> Result<Value> {
    if reply.get("interrupted_v1").is_none() {
        if reply.get("published_v1").is_some()
            || reply.get("delivery_token").is_some()
            || (row.get("delivery_token").is_some()
                && reply.get("skipped").is_some_and(|v| v != false))
        {
            return Err(INVALID);
        }
        return stopped.map_or(Ok(reply), Err);
    }
    let reason = match (stopped, reply["reason"].as_str()) {
        (
            Some(s @ (LOW | UNKNOWN)),
            Some("cancelled" | "disk_space_low" | "disk_space_unknown"),
        ) => s,
        (Some(s), _) => return Err(s),
        (None, Some("disk_space_low")) => LOW,
        (None, Some("disk_space_unknown")) => UNKNOWN,
        _ => return Err(INVALID),
    };
    if reply.as_object().map(|o| o.len()) == Some(3)
        && row["delivery_token"].as_str().is_some_and(valid)
        && reply["interrupted_v1"] == row["delivery_token"]
        && let (Some(upper), Some(size)) = (reply["upper"].as_i64(), row["size"].as_i64())
        && size > 0
        && (0..=size).contains(&upper)
    {
        settle(upper);
    }
    Err(reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_and_result_kind_are_not_interchangeable() {
        let token = "a".repeat(64);
        let row = json!({"size":12,"delivery_token":token});
        let proof =
            json!({"published_v1":token,"bytes":12,"sha256":"c".repeat(64),"reused_bytes":0});
        assert!(publication(&row, &token, Value::Null).unwrap().is_none());
        assert!(terminal(&row, json!({"skipped":true}), None, |_| panic!()).is_err());
        assert!(publication(&row, &"b".repeat(64), proof.clone()).is_err());
        let done = publication(&row, &token, proof.clone()).unwrap().unwrap();
        assert!(done.get("published_v1").is_none());
        assert!(terminal(&row, proof, None, |_| panic!()).is_err());
        assert_eq!(request(&row, None).unwrap()["proof_only"], false);
        assert_eq!(request(&row, Some(&token)).unwrap()["proof_only"], true);
    }

    #[test]
    fn interrupted_only_settles_bound_disk_terminals() {
        let row = json!({"size":12,"delivery_token":"a".repeat(64)});
        let mut p = json!({"interrupted_v1":row["delivery_token"],"reason":"cancelled","upper":4});
        assert!(terminal(&row, p.clone(), None, |_| panic!()).is_err());
        let mut charged = vec![];
        assert_eq!(
            terminal(&row, p.clone(), Some(LOW), |n| charged.push(n)),
            Err(LOW)
        );
        p["reason"] = json!("disk_space_unknown");
        assert_eq!(
            terminal(&row, p.clone(), None, |n| charged.push(n)),
            Err(UNKNOWN)
        );
        assert_eq!(charged, [4, 4]);
        for bad in [json!(-1), json!(13), json!(1.5), Value::Null] {
            p["upper"] = bad;
            assert_eq!(terminal(&row, p.clone(), None, |_| panic!()), Err(UNKNOWN));
        }
        p["upper"] = json!(0);
        p["interrupted_v1"] = json!("b".repeat(64));
        assert_eq!(terminal(&row, p, None, |_| panic!()), Err(UNKNOWN));
    }
}
