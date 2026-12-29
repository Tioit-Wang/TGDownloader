use super::*;
use crate::storage::queue::{Backoff, Job};
use crate::storage::speed::MAX_FILES;

pub(super) struct Batch<'a> {
    pub db: &'a Store,
    pub root: &'a Path,
    pub data: &'a Path,
    pub user: i64,
    pub events: &'a Channel<Value>,
}

pub(super) struct Outcome {
    pub completed: usize,
    pub reconnect: Vec<(Job, u32)>,
    pub error: Option<&'static str>,
}

// Pausing or cancelling one retry must not abandon the rest of the batch.
pub(super) fn pending_retry<'a>(
    db: &Store,
    retries: &'a [(Job, u32)],
) -> Result<Option<(&'a Job, u32)>> {
    let mut selected = None;
    for (job, delay) in retries {
        if selected.is_none_or(|(_, d)| d < *delay)
            && db.retry_pending(job).map_err(|_| "读取退避失败")?
        {
            selected = Some((job, *delay));
        }
    }
    Ok(selected)
}

#[cfg(test)]
#[test]
fn batch_parallel_receipts_network_and_quota() {
    for (mode, files, expected, charged) in [
        ("batch", 2, 2, 6),
        ("batchLost", 2, 1, 6),
        ("batchQuota", 2, 1, 3),
        ("batchQuota", 4, 3, 9),
        ("batchFour", 4, 4, 12),
        ("batchRetry", 4, 2, 12),
        ("batchDisconnect", 4, 1, 12),
        ("batchMixed", 4, 1, 12),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("media");
        let data = tmp.path().join("app");
        std::fs::create_dir_all(root.join("-10")).unwrap();
        std::fs::create_dir(&data).unwrap();
        let db = Store::open(&data.join("db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.quota(1, Some([charged, 100, 0, 0])).unwrap();
        let rows=(1..=files).map(|id|{
            let path=format!("-10/{id}_photo_{id}.jpg");std::fs::write(root.join(&path),id.to_string().repeat(3)).unwrap();
            json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":path})
        }).collect();
        let dir = root.to_str().unwrap().to_string();
        db.enqueue(1, dir.clone(), rows).unwrap();
        if mode == "batchRetry" {
            db.call(|db| {
                db.execute("UPDATE tasks SET network_failures=1 WHERE message=3", [])?;
                Ok(())
            })
            .unwrap();
        }
        let events = Channel::new(|_| Ok(()));
        let batch = Batch {
            db: &db,
            root: &root,
            data: &data,
            user: 1,
            events: &events,
        };
        let mut w = crate::ipc::tests::open(mode).unwrap();
        for invalid in [0, 5] {
            assert!(batch.run(&mut w, invalid).is_err());
        }
        let outcome = batch
            .run_with(&mut w, files, disk::test_guard)
            .unwrap()
            .unwrap();
        assert_eq!(outcome.completed, expected, "{mode}: {:?}", outcome.error);
        assert_eq!(
            outcome.error.is_some(),
            matches!(mode, "batchMixed" | "batchQuota"),
            "{mode}"
        );
        assert_eq!(db.cooling(1).unwrap(), mode == "batchMixed");
        assert_eq!(db.speed.current(1, &dir), 0);
        let mut jobs = db.queue_rows(1, dir).unwrap();
        jobs.sort_by_key(|j| j["message"].as_i64());
        assert_eq!(jobs.len(), files);
        assert!(jobs.iter().all(|j| j["attempt"] == 1));
        let states: Vec<_> = jobs.iter().map(|j| j["state"].as_str().unwrap()).collect();
        match mode {
            "batchRetry" => {
                assert_eq!(states, ["completed", "cooldown", "cooldown", "completed"]);
                let (job, delay) = pending_retry(&db, &outcome.reconnect).unwrap().unwrap();
                assert_eq!(delay, 15);
                assert_eq!(job.row["message_id"], 3);
                assert!(db.control(1, job.id, Control::Cancel).unwrap());
                let (other, remaining) = pending_retry(&db, &outcome.reconnect).unwrap().unwrap();
                assert_eq!((other.row["message_id"].as_i64(), remaining), (Some(2), 5));
                assert!(db.control(1, other.id, Control::Pause).unwrap());
                assert!(pending_retry(&db, &outcome.reconnect).unwrap().is_none());
            }
            "batchDisconnect" => {
                assert_eq!(states, ["cooldown", "cooldown", "cooldown", "completed"]);
                assert_eq!(outcome.reconnect.len(), 3);
                assert_eq!(
                    pending_retry(&db, &outcome.reconnect).unwrap().unwrap().1,
                    5
                );
            }
            "batchMixed" => {
                assert_eq!(states, ["completed", "cooldown", "failed", "cooldown"]);
                assert_eq!(jobs[3]["reason"], "平台等待");
                assert!(outcome.error.unwrap().contains("平台等待"));
                assert!(outcome.reconnect.is_empty());
            }
            _ => assert_eq!(!outcome.reconnect.is_empty(), mode == "batchLost"),
        }
        assert_eq!(
            jobs.iter().filter(|j| j["state"] == "completed").count(),
            expected
        );
        if mode == "batchQuota" {
            assert!(jobs.iter().any(|j| j["state"] == "paused"))
        }
        let q = db.quota(1, None).unwrap();
        assert_eq!(q["today"], charged);
        assert_eq!(q["confirmed"], expected * 3);
    }
}

#[cfg(test)]
pub(crate) fn test_pair(db: &Store, root: &Path, data: &Path, mode: &str) {
    let events = Channel::new(|_| Ok(()));
    let batch = Batch {
        db,
        root,
        data,
        user: 1,
        events: &events,
    };
    let mut worker = crate::ipc::tests::open(mode).unwrap();
    let outcome = batch
        .run_with(&mut worker, 2, disk::test_guard)
        .unwrap()
        .unwrap();
    assert_eq!(outcome.completed, 2, "{:?}", outcome.error);
    assert!(outcome.reconnect.is_empty());
}

impl<'a> Batch<'a> {
    pub fn run(&self, worker: &mut Worker, files: usize) -> Result<Option<Outcome>> {
        self.run_with(worker, files, disk::Guard::new)
    }

    fn run_with(
        &self,
        worker: &mut Worker,
        files: usize,
        guard_for: impl Fn(&'a Path, &'a Path, u64) -> Result<disk::Guard<'a>>,
    ) -> Result<Option<Outcome>> {
        if !(1..=MAX_FILES).contains(&files) {
            return Err("并发文件数无效");
        }
        let db = self.db;
        let dir = self.root.to_str().ok_or("目录不可用")?;
        let mut jobs = Vec::new();
        let mut results = Vec::new();
        let mut transfer_indices = Vec::new();
        let mut reserved = Vec::new();
        let mut guards = Vec::new();
        let mut needed = 0u64;
        let start = Instant::now();
        for i in 0..files {
            let Some(job) = db
                .claim_next(self.user, dir.into())
                .map_err(|_| "读取任务失败")?
            else {
                break;
            };
            let ready = (|| {
                validate_source(worker, &job.row)?;
                if !db.active(&job).map_err(|_| "队列不可用")? {
                    return Err("任务已停止");
                }
                reuse::find(db, self.root, &job, start)
            })();
            let stop = ready.is_err();
            jobs.push(job);
            results.push(ready);
            if stop {
                break;
            }
            if matches!(results[i], Ok(None)) {
                transfer_indices.push(i);
            }
        }
        if jobs.is_empty() {
            return Ok(None);
        }
        let blocked = results
            .iter()
            .any(|r| matches!(r, Err(PLATFORM_WAIT | NETWORK | crate::workspace::EXPIRED)));
        let mut sending = vec![];
        for i in transfer_indices {
            let job = &jobs[i];
            if blocked {
                db.defer(job).map_err(|_| "退回未派发任务失败")?;
                results[i] = Err("任务已停止");
                continue;
            }
            let prepare = (|| {
                let size = job.row["size"].as_u64().ok_or("大小未知")?;
                let sum = needed.checked_add(size).ok_or("大小异常")?;
                let guard = guard_for(self.root, self.data, sum)?;
                self.events
                    .send(json!({"at":job.id,"bytes":0,"total":size}))
                    .map_err(|_| "窗口已关闭")?;
                let key = db.reserve(job).map_err(|_| "额度预留失败")??;
                needed = sum;
                reserved.push(key);
                guards.push(guard);
                sending.push(i);
                Ok(())
            })();
            if let Err(e) = prepare {
                results[i] = Err(e)
            }
        }
        let rows: Vec<_> = sending.iter().map(|&i| &jobs[i].row).collect();
        let mut meters: [metrics::Meter; MAX_FILES] = Default::default();
        let replies = multiplex::exchange(
            worker,
            &rows,
            |k| {
                if !db.active(&jobs[sending[k]]).map_err(|_| "队列不可用")? {
                    return Err("任务已停止");
                }
                guards[k].poll()
            },
            |k, mut p| {
                meters[k].update(&mut p, start.elapsed());
                let rate = if p["bytes"] == p["total"] {
                    0
                } else {
                    p["bps"].as_u64().unwrap_or(0)
                };
                db.speed.report(self.user, dir, k, rate);
                p["at"] = json!(jobs[sending[k]].id);
                let _ = self.events.send(p);
            },
        );
        for k in 0..sending.len() {
            db.speed.report(self.user, dir, k, 0);
        }
        let mut outcome = Outcome {
            completed: 0,
            reconnect: Vec::new(),
            error: None,
        };
        for (k, reply) in replies.into_iter().enumerate() {
            let i = sending[k];
            let job = &jobs[i];
            results[i]=reply.map_err(|e|guards[k].failure(e)).and_then(|reply|{
                let (file,digest)=verify(self.root,&job.row,&reply).map_err(|e|guards[k].failure(e))?;
                db.settle(self.user,reserved[k],reply["reused_bytes"].as_i64().ok_or("复用字节异常")?).map_err(|_|"额度结算失败，已保留预留额")?;
                Ok(Some(json!({"owns_file":true,"at":job.id,"file":file,"sha256":digest,"reused":reply["reused_bytes"],"bytes":reply["bytes"],"total":reply["bytes"],"ms":start.elapsed().as_millis() as u64,"cleanup":reply["skipped"]==false})))
            });
        }
        for (job, result) in jobs.iter().zip(&results) {
            if matches!(result, Err(PLATFORM_WAIT)) {
                persist_wait(worker, db, job)?;
                record_event(self.data, Action::PlatformWait);
                outcome.error = Some("平台等待，请在冷却结束后执行队列");
            }
        }
        for (job, result) in jobs.into_iter().zip(results) {
            match result {
                Ok(Some(receipt)) => match self.commit(worker, &job, receipt, start) {
                    Ok(done) => outcome.completed += usize::from(done),
                    Err(e) => {
                        let _ = db.stop_job(job, Stop::Paused(e.into()));
                        outcome.error.get_or_insert(e);
                    }
                },
                Ok(None) => return Err("缺少传输结果"),
                Err(PLATFORM_WAIT | "任务已停止") => (),
                Err(NETWORK) => {
                    record_event(self.data, Action::Interrupted);
                    match db.network_failure(&job).map_err(|_| "保存退避失败")? {
                        Backoff::Stopped => (),
                        Backoff::Exhausted => {
                            outcome
                                .error
                                .get_or_insert("自动重试已达上限，请检查代理后手动重试");
                        }
                        Backoff::Wait(n) => outcome.reconnect.push((job, n)),
                    }
                }
                Err(reason) => {
                    let stop = if reason.contains("禁止保存")
                        || reason.contains("无权限")
                        || reason.contains("已删除")
                    {
                        Stop::Skipped(reason.into())
                    } else if disk::pause(reason)
                        || reason.contains("额度")
                        || reason.contains("下载时段")
                    {
                        Stop::Paused(reason.into())
                    } else {
                        Stop::Failed(reason.into())
                    };
                    let skipped = matches!(stop, Stop::Skipped(_));
                    if db.stop_job(job, stop).map_err(|_| "记录失败状态异常")? && !skipped {
                        outcome.error.get_or_insert(reason);
                    }
                }
            }
        }
        // Always record every backoff, but never reconnect through a hard stop.
        if outcome.error.is_some() {
            outcome.reconnect.clear();
        }
        Ok(Some(outcome))
    }

    fn commit(
        &self,
        worker: &mut Worker,
        job: &Job,
        mut receipt: Value,
        start: Instant,
    ) -> Result<bool> {
        let mut duplicate = None;
        if receipt["cleanup"].take() == true {
            let digest = receipt["sha256"].as_str().ok_or("缺少摘要")?.to_owned();
            let file = receipt["file"].as_str().ok_or("缺少文件")?.to_owned();
            if let Some(candidate) = reuse::lookup(self.db, self.root, job, start, Some(&digest))?
                && let Some(original) = candidate["file"].as_str()
                && !original.eq_ignore_ascii_case(&file)
            {
                duplicate = Some((file, digest));
                receipt["file"] = json!(original);
                receipt["owns_file"] = json!(false);
            }
        }
        if !self
            .db
            .complete_job(job.clone(), receipt.clone())
            .map_err(|_| "回执写入失败")?
        {
            return Ok(false);
        }
        record_event(self.data, Action::Completed);
        self.events.send(receipt).map_err(|_| "窗口已关闭")?;
        if let Some((path, sha)) = duplicate
            && reuse::unreferenced(self.db, path)?
        {
            reuse::cleanup(worker, &job.row, &sha)
                .map_err(|_| "回执已保存，重复副本清理未确认，请核对磁盘")?;
        }
        Ok(true)
    }
}
