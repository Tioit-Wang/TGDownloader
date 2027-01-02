use super::*;
use crate::storage::speed::{Download, DownloadWindow, MAX_FILES};
use std::collections::{HashMap, HashSet};

#[path = "proof.rs"]
mod proof;
pub(super) use proof::published;

// Drain both download terminals and cancel acknowledgements before handing
// the shared worker back to metadata or cleanup queries.
pub(super) fn exchange(
    worker: &mut Worker,
    rows: &[&Value],
    check: impl FnMut(usize) -> Result<()>,
    notify: impl FnMut(usize, Value),
) -> Vec<Result<Value>> {
    exchange_proven(worker, rows, None, check, notify, |_, _| {})
}

pub(super) fn exchange_proven(
    worker: &mut Worker,
    rows: &[&Value],
    window: Option<&DownloadWindow>,
    check: impl FnMut(usize) -> Result<()>,
    notify: impl FnMut(usize, Value),
    settle: impl FnMut(usize, i64),
) -> Vec<Result<Value>> {
    run_with_cap(
        worker,
        rows,
        window,
        check,
        notify,
        crate::storage::playback::download_cap,
        settle,
    )
}

const SAMPLE: Duration = Duration::from_millis(250);

fn set_cap(worker: &mut Worker, cap: usize) -> std::result::Result<u64, crate::ipc::Failure> {
    worker.send(
        json!({"method":"playback_cap","bytes_per_second":cap}),
        Duration::from_secs(5),
    )
}

fn run_with_cap(
    worker: &mut Worker,
    rows: &[&Value],
    window: Option<&DownloadWindow>,
    mut check: impl FnMut(usize) -> Result<()>,
    mut notify: impl FnMut(usize, Value),
    mut sample: impl FnMut() -> usize,
    mut settle: impl FnMut(usize, i64),
) -> Vec<Result<Value>> {
    if !(1..=MAX_FILES).contains(&rows.len()) {
        return vec![Err("并发文件数无效"); rows.len()];
    }
    let mut pending = HashMap::new();
    let mut controls = HashSet::new();
    let mut results = vec![None; rows.len()];
    let mut stopping = vec![None; rows.len()];
    let run = (|| -> Result<()> {
        // A reused process can still have the last batch's cap. Confirm even
        // zero before submitting any file, then multiplex live changes by ID.
        let mut cap = sample();
        let initial = set_cap(worker, cap).map_err(ipc_failure)?;
        let ack = worker.receive().map_err(ipc_failure)?;
        if ack.id != initial || ack.kind != Kind::Result || ack.data != cap {
            return Err("播放限速响应异常");
        }
        let mut next = Instant::now() + SAMPLE;
        let mut updating = None;
        for (i, row) in rows.iter().enumerate() {
            if let Err(e) = check(i) {
                results[i] = Some(Err(e));
                continue;
            }
            let id = worker
                .send(proof::request(row, None)?, Duration::from_secs(86400))
                .map_err(ipc_failure)?;
            pending.insert(id, (i, Download::default()));
        }
        while !pending.is_empty() || !controls.is_empty() || updating.is_some() {
            if !pending.is_empty() && Instant::now() >= next {
                next = Instant::now() + SAMPLE;
                let desired = sample();
                if updating.is_none() && desired != cap {
                    match set_cap(worker, desired) {
                        Ok(id) => {
                            updating = Some(id);
                            cap = desired;
                        }
                        // Don't interrupt a transfer for a full shared queue.
                        Err(crate::ipc::Failure::Busy) => (),
                        Err(e) => return Err(ipc_failure(e)),
                    }
                }
            }
            for (&id, &(i, _)) in &pending {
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
                .receive_slice(if pending.is_empty() {
                    SAMPLE
                } else {
                    next.saturating_duration_since(Instant::now())
                })
                .map_err(ipc_failure)?
            else {
                continue;
            };
            if updating == Some(event.id) {
                if event.kind != Kind::Result || event.data != cap {
                    return Err("播放限速响应异常");
                }
                updating = None;
                continue;
            }
            if controls.remove(&event.id) {
                if event.kind == Kind::Progress {
                    return Err("取消响应异常");
                }
                continue;
            }
            let (index, counter) = pending.get_mut(&event.id).ok_or("下载响应不匹配")?;
            let i = *index;
            // Timestamp at receipt, not when the slowest sibling drains. A
            // progress frame and its terminal share one request high-water mark.
            if let Some(window) = window
                && matches!(event.kind, Kind::Progress | Kind::Result)
            {
                counter.observe(&event.data, Instant::now(), window);
            }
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
            } else if event.kind == Kind::Result {
                proof::terminal(rows[i], event.data, stopping[i].map(|s| s.0), |n| {
                    settle(i, n)
                })
            } else if let Some((reason, _)) = stopping[i] {
                Err(reason)
            } else {
                Err(match event.data.as_str() {
                    Some("disk_space_low") => crate::storage::volume::LOW,
                    Some("disk_space_unknown") => crate::storage::volume::UNKNOWN,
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
    fn playback_updates_drain_after_cancel_and_terminal() {
        let mut worker = crate::ipc::tests::open("playback").unwrap();
        let status = json!({"method":"status"});
        let before = query(&mut worker, status.clone()).unwrap();
        let mut first = true;
        let mut seen = vec![];
        let caps = [131072, 1048576, 131072, 0];
        let mut changes = caps.into_iter();
        let mut last = Instant::now();
        let replies = run_with_cap(
            &mut worker,
            &[&json!({"size":11}), &json!({"size":22})],
            None,
            |i| {
                if i == 1 && !std::mem::take(&mut first) {
                    return Err("任务已停止");
                }
                Ok(())
            },
            |i, p| {
                assert_eq!(i, 0);
                seen.push((p["bytes"].as_u64().unwrap(), last.elapsed().as_millis()));
                last = Instant::now();
            },
            || changes.next().unwrap_or(0),
            |_, _| panic!(),
        );
        assert_eq!(replies, [Ok(json!(11)), Err("任务已停止")]);
        let after = query(&mut worker, status).unwrap();
        assert!(before["pid"].is_number());
        assert_eq!(before["pid"], after["pid"]);
        assert_eq!(after["caps"], json!(caps));
        println!("FIXTURE same_pid=true caps={caps:?} bytes_interval_ms={seen:?}");
        assert_eq!(seen.iter().map(|s| s.0).collect::<Vec<_>>(), [2, 3, 4]);
        assert!(seen.iter().all(|s| (200..=500).contains(&s.1)));
    }

    #[test]
    fn playback_rejects_wrong_startup_echo() {
        let mut worker = crate::ipc::tests::open("badCap").unwrap();
        let replies = exchange(&mut worker, &[&json!({})], |_| panic!(), |_, _| panic!());
        assert_eq!(replies, [Err("播放限速响应异常")]);
    }

    #[test]
    fn volume_terminals_pause_without_network_retry() {
        for (mode, expected) in [
            ("disk_space_low", crate::storage::volume::LOW),
            ("disk_space_unknown", crate::storage::volume::UNKNOWN),
        ] {
            let mut w = crate::ipc::tests::open(mode).unwrap();
            let replies = exchange(&mut w, &[&json!({"size":1})], |_| Ok(()), |_, _| panic!());
            assert_eq!(replies, [Err(expected)]);
            assert!(disk::pause(expected));
            assert_ne!(expected, NETWORK);
        }
    }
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
