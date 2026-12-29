use super::*;
use crate::storage::speed::MAX_FILES;
use std::collections::{HashMap, HashSet};

// Drain both download terminals and cancel acknowledgements before handing
// the shared worker back to metadata or cleanup queries.
pub(super) fn exchange(
    worker: &mut Worker,
    rows: &[&Value],
    mut check: impl FnMut(usize) -> Result<()>,
    mut notify: impl FnMut(usize, Value),
) -> Vec<Result<Value>> {
    if !(1..=MAX_FILES).contains(&rows.len()) {
        return vec![Err("并发文件数无效"); rows.len()];
    }
    let mut pending = HashMap::new();
    let mut controls = HashSet::new();
    let mut results = vec![None; rows.len()];
    let mut stopping = vec![None; rows.len()];
    let run = (|| -> Result<()> {
        for (i, row) in rows.iter().enumerate() {
            if let Err(e) = check(i) {
                results[i] = Some(Err(e));
                continue;
            }
            let id=worker.send(json!({"method":"download","peer":row["peer"],"message_id":row["message_id"],"media_id":row["media_id"],"size":row["size"],"path":row["path"]}),Duration::from_secs(86400)).map_err(ipc_failure)?;
            pending.insert(id, i);
        }
        while !pending.is_empty() || !controls.is_empty() {
            for (&id, &i) in &pending {
                if let Some((_, deadline)) = stopping[i] {
                    if Instant::now() >= deadline {
                        return Err(NETWORK);
                    }
                } else if let Err(reason) = check(i) {
                    stopping[i] = Some((reason, Instant::now() + Duration::from_secs(5)));
                    controls.insert(
                        worker
                            .cancel(id, Duration::from_secs(5))
                            .map_err(ipc_failure)?,
                    );
                }
            }
            let Some(event) = worker
                .receive_slice(Duration::from_millis(250))
                .map_err(ipc_failure)?
            else {
                continue;
            };
            if controls.remove(&event.id) {
                if event.kind == Kind::Progress {
                    return Err("取消响应异常");
                }
                continue;
            }
            let i = *pending.get(&event.id).ok_or("下载响应不匹配")?;
            if event.kind == Kind::Progress {
                if stopping[i].is_none() {
                    notify(
                        i,
                        json!({"bytes":event.data["bytes"],"total":rows[i]["size"],"seconds":event.data["seconds"],"retry":event.data["retry"]}),
                    );
                }
                continue;
            }
            pending.remove(&event.id);
            results[i] = Some(if event.kind == Kind::Error && event.data == "flood_wait" {
                Err(PLATFORM_WAIT)
            } else if let Some((reason, _)) = stopping[i] {
                Err(reason)
            } else if event.kind == Kind::Result {
                Ok(event.data)
            } else {
                Err(match event.data.as_str() {
                    Some(code) if crate::workspace::expired(code) => crate::workspace::EXPIRED,
                    Some(code) if transient(code) => NETWORK,
                    Some("output_exists") => "目标文件存在，不会覆盖",
                    Some("media_changed") => "媒体已变更",
                    _ => "下载失败，请检查授权、空间与网络",
                })
            });
        }
        Ok(())
    })();
    let failure = run.err().unwrap_or("下载结果缺失");
    results
        .into_iter()
        .enumerate()
        .map(|(i, r)| r.unwrap_or_else(|| Err(stopping[i].map_or(failure, |s| s.0))))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expired_session_metadata_and_transfer() {
        let mut w = crate::ipc::tests::open("expired").unwrap();
        assert_eq!(
            query(&mut w, json!({"method":"status"})),
            Err(crate::workspace::EXPIRED)
        );
        let replies = exchange(&mut w, &[&json!({"size":1})], |_| Ok(()), |_, _| {});
        assert_eq!(replies, [Err(crate::workspace::EXPIRED)]);
    }
    #[test]
    fn multiplex_reversed_terminals_and_progress() {
        // The fixture withholds the first reply until both requests are in flight.
        let tmp = tempfile::tempdir().unwrap();
        let acquire = || crate::profile::Profile::acquire(tmp.path(), std::num::NonZeroU64::MIN);
        let mut w = crate::ipc::tests::with_profile(acquire().unwrap(), "pair");
        assert!(acquire().is_err());
        let mut seen = vec![];
        let replies = exchange(
            &mut w,
            &[&json!({"size":11}), &json!({"size":22})],
            |_| Ok(()),
            |i, p| seen.push((i, p["bytes"].clone(), p["total"].clone())),
        );
        assert_eq!(
            seen,
            vec![(1, json!(7), json!(22)), (0, json!(3), json!(11))]
        );
        assert_eq!(replies, [Ok(json!(11)), Ok(json!(22))]);
        assert_eq!(query(&mut w, json!({"method":"status"})), Ok(json!(true)));
    }
    #[test]
    fn four_in_flight_reverse_and_cancel_middle() {
        for cancel in [false, true] {
            let mode = if cancel { "fourCancel" } else { "four" };
            let mut w = crate::ipc::tests::open(mode).unwrap();
            let rows = [11, 22, 33, 44].map(|size| json!({"size":size}));
            let mut seen = Vec::new();
            let mut first = true;
            let replies = exchange(
                &mut w,
                &rows.each_ref(),
                |i| {
                    if cancel && i == 2 && !std::mem::take(&mut first) {
                        return Err("任务已停止");
                    }
                    Ok(())
                },
                |i, p| {
                    assert_eq!(p["total"], rows[i]["size"]);
                    assert_eq!(p["bytes"], i + 1);
                    seen.push(i);
                },
            );
            assert_eq!(
                seen,
                if cancel {
                    vec![3, 1, 0]
                } else {
                    vec![3, 2, 1, 0]
                }
            );
            let mut expected = [11, 22, 33, 44].map(|size| Ok(json!(size)));
            if cancel {
                expected[2] = Err("任务已停止");
            }
            assert_eq!(replies, expected);
            assert_eq!(query(&mut w, json!({"method":"status"})), Ok(json!(true)));
        }
    }

    #[test]
    fn multiplex_cancel_one_drains_late_ack() {
        let mut w = crate::ipc::tests::open("pairCancel").unwrap();
        let mut first = true;
        let replies = exchange(
            &mut w,
            &[&json!({"size":11}), &json!({"size":22})],
            |i| {
                if i == 0 && !std::mem::take(&mut first) {
                    return Err("任务已停止");
                }
                Ok(())
            },
            |_, _| {},
        );
        assert_eq!(replies, [Err("任务已停止"), Ok(json!(22))]);
        assert_eq!(query(&mut w, json!({"method":"status"})), Ok(json!(true)));
    }
}
