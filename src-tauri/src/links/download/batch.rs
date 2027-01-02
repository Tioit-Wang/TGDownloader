use super::*;
use crate::storage::queue::{Backoff, Job};
use crate::storage::speed::MAX_FILES;

fn gates() -> (bool, bool) {
    (
        crate::links::cadence::running() && !manual_pending(),
        crate::links::cadence::subscription_allowed(),
    )
}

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
fn album_link_starts_automatically_and_verifies_both_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    let data = tmp.path().join("app");
    std::fs::create_dir_all(root.join("-10")).unwrap();
    std::fs::create_dir(&data).unwrap();
    let db = Store::open(&data.join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let dir = root.to_str().unwrap().to_owned();
    let mut worker = crate::ipc::tests::open("batchAlbum").unwrap();
    let preview = preview("t.me/news/2?single", |link| resolve(&mut worker, link)).unwrap();
    assert_eq!(preview["count"], 2);
    let plan = Plan::new(1, root.clone(), String::new(), &preview).unwrap();
    let items = plan.select(Some(vec![0, 1])).unwrap();
    assert_eq!(db.enqueue(1, dir.clone(), items).unwrap(), 2);
    assert!(
        automatic::pending(&db, 1, dir.clone(), false)
            .unwrap()
            .is_some()
    );
    for row in db.queue_rows(1, dir.clone()).unwrap() {
        // The mock engine returns the SHA-256 of each three-byte fixture.
        std::fs::write(
            root.join(row["path"].as_str().unwrap()),
            row["message"].to_string().repeat(3),
        )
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
    let result = batch
        .run_scoped(&mut worker, 2, disk::test_guard, true, || (true, false))
        .unwrap()
        .unwrap();
    assert_eq!(result.completed, 2, "{:?}", result.error);
    assert!(
        automatic::pending(&db, 1, dir.clone(), false)
            .unwrap()
            .is_none()
    );
    assert!(
        db.queue_rows(1, dir)
            .unwrap()
            .iter()
            .all(|r| r["state"] == "completed")
    );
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
            let path=format!("-10/{id}_photo_{id}.jpg");
            json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":path})
        }).collect();
        let dir = root.to_str().unwrap().to_string();
        db.enqueue(1, dir.clone(), rows).unwrap();
        for row in db.queue_rows(1, dir.clone()).unwrap() {
            std::fs::write(
                root.join(row["path"].as_str().unwrap()),
                row["message"].to_string().repeat(3),
            )
            .unwrap();
        }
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
        guard_for: impl Fn(&'a Store, &'a Path, &'a Path, &Value) -> Result<disk::Guard<'a>>,
    ) -> Result<Option<Outcome>> {
        self.run_scoped(worker, files, guard_for, false, gates)
    }
    pub(super) fn automatic(&self, worker: &mut Worker, files: usize) -> Result<Option<Outcome>> {
        self.run_scoped(worker, files, disk::Guard::new, true, gates)
    }
    fn run_scoped(
        &self,
        worker: &mut Worker,
        files: usize,
        guard_for: impl Fn(&'a Store, &'a Path, &'a Path, &Value) -> Result<disk::Guard<'a>>,
        automatic: bool,
        policy: impl Fn() -> (bool, bool),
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
        let mut offsets = vec![std::cell::Cell::new(0u64); files];
        let start = Instant::now();
        for i in 0..files {
            let (background, subscriptions) = policy();
            if automatic && !background {
                break;
            }
            let Some(job) = db
                .claim_permitted(self.user, dir.into(), automatic, subscriptions)
                .map_err(|_| "读取任务失败")?
            else {
                break;
            };
            let ready = (|| {
                if job.row["subscription"] == true {
                    remote::validate(worker, db, &job)?;
                } else {
                    validate_source(worker, &job.row)?;
                }
                if !db.active(&job).map_err(|_| "下载服务不可用")? {
                    return Err("任务已停止");
                }
                if let Some(receipt) = db.verified_delivery(&job).map_err(|_| "读取交付凭证失败")?
                {
                    let proof = json!({"bytes":receipt["bytes"],"reused_bytes":receipt["reused"],"sha256":receipt["sha256"]});
                    let (file, _) = verify(self.root, &job.row, &proof)?;
                    if receipt["file"] != file
                        || receipt["at"] != job.id
                        || receipt["owns_file"] != true
                    {
                        return Err("交付凭证与任务不符");
                    }
                    return Ok(Some(receipt));
                }
                if let Some(token) = db
                    .delivery_token(&job, None)
                    .map_err(|_| "读取交付凭证失败")?
                {
                    if let Some(proof) = multiplex::published(worker, &job.row, &token)? {
                        let (file, digest) = verify(self.root, &job.row, &proof)?;
                        let receipt = json!({"owns_file":true,"at":job.id,"file":file,"sha256":digest,
                            "reused":0,"bytes":proof["bytes"],"total":proof["bytes"],"ms":start.elapsed().as_millis() as u64});
                        if !db
                            .recover_delivery(&job, &receipt)
                            .map_err(|_| "恢复交付凭证失败")?
                        {
                            return Err("交付凭证与任务不符");
                        }
                        return Ok(Some(receipt));
                    }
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
        let mut requests = Vec::new();
        for i in transfer_indices {
            let job = &jobs[i];
            if blocked {
                db.defer(job).map_err(|_| "退回未派发任务失败")?;
                results[i] = Err("任务已停止");
                continue;
            }
            let prepare = (|| {
                let size = job.row["size"].as_u64().ok_or("大小未知")?;
                let mut guard = guard_for(db, self.root, self.data, &job.row)?;
                guard.warn(job.id, size, self.events);
                self.events
                    .send(json!({"at":job.id,"bytes":0,"total":size}))
                    .map_err(|_| "窗口已关闭")?;
                let key = db.reserve(job).map_err(|_| "额度预留失败")??;
                let Ok(Some(token)) = db.delivery_token(job, Some(key)) else {
                    db.settle(self.user, key, size as i64)
                        .map_err(|_| "释放预留失败")?;
                    return Err("无法绑定交付凭证");
                };
                let mut request = job.row.clone();
                request["delivery_token"] = json!(token);
                requests.push(request);
                reserved.push(key);
                guards.push(guard);
                sending.push(i);
                Ok(())
            })();
            if let Err(e) = prepare {
                results[i] = Err(e)
            }
        }
        let mut submitted = vec![false; sending.len()];
        let rows: Vec<_> = requests.iter().collect();
        let mut meters: [metrics::Meter; MAX_FILES] = Default::default();
        let window = db.speed.downloads(db.traffic_scope(self.user, dir));
        let replies = multiplex::exchange_proven(
            worker,
            &rows,
            Some(&window),
            |k| {
                if !db.active(&jobs[sending[k]]).map_err(|_| "下载服务不可用")? {
                    return Err("任务已停止");
                }
                let i = sending[k];
                guards[k].progress(offsets[i].get())?;
                guards[k].poll()?;
                if !submitted[k] {
                    let (background, subscriptions) = policy();
                    let yield_slot = automatic && !background;
                    let paused = jobs[i].row["subscription"] == true && !subscriptions;
                    if yield_slot
                        || paused
                        || !db.start_transfer(&jobs[i]).map_err(|_| "下载服务不可用")?
                    {
                        db.defer(&jobs[i]).map_err(|_| "退回未派发任务失败")?;
                        return Err("任务已停止");
                    }
                    submitted[k] = true;
                }
                guards[k].warn(
                    jobs[i].id,
                    jobs[i].row["size"].as_u64().ok_or("大小未知")?,
                    self.events,
                );
                Ok(())
            },
            |k, mut p| {
                if let Some(n) = p["bytes"]
                    .as_u64()
                    .filter(|n| Some(*n) <= p["total"].as_u64())
                {
                    offsets[sending[k]].set(n);
                }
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
            |k, upper| {
                // A stale or invalid terminal must never refund an uncertain transfer.
                let _ = db.settle_interrupted(&jobs[sending[k]], reserved[k], upper);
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
            if !submitted[k] {
                db.settle(
                    self.user,
                    reserved[k],
                    job.row["size"].as_i64().ok_or("大小未知")?,
                )
                .map_err(|_| "释放预留失败")?;
            }
            results[i]=reply.map_err(|e|guards[k].failure(e)).and_then(|reply|{
                let (file,digest)=verify(self.root,&job.row,&reply).map_err(|e|guards[k].failure(e))?;
                let receipt=json!({"owns_file":true,"at":job.id,"file":file,"sha256":digest,"reused":reply["reused_bytes"],"bytes":reply["bytes"],"total":reply["bytes"],"ms":start.elapsed().as_millis() as u64});
                db.settle_verified(job,reserved[k],&receipt).map_err(|_|"额度结算失败，已保留预留额")?;
                Ok(Some(receipt))
            });
        }
        for (job, result) in jobs.iter().zip(&results) {
            if matches!(result, Err(PLATFORM_WAIT)) {
                persist_wait(worker, db, job)?;
                record_event(self.data, Action::PlatformWait);
                outcome.error = Some("平台等待，冷却结束后自动继续下载");
            }
        }
        drop(guards);
        for ((job, result), offset) in jobs.into_iter().zip(results).zip(offsets.drain(..)) {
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
                Err(crate::storage::volume::LOW) => {
                    if db
                        .pause_space(&job, offset.get())
                        .map_err(|_| "记录空间暂停失败")?
                    {
                        let _=self.events.send(json!({"at":job.id,"bytes":offset.get(),"total":job.row["size"],"disk":"paused","reason":"space"}));
                    }
                    // Keep dispatching independent volumes; paused rows cannot be reclaimed.
                }
                Err(reason) => {
                    let stop = if matches!(
                        reason,
                        remote::DENIED | EXPIRY_UNKNOWN | "资源访问待核验" | "消息已删除或不可见"
                    ) || reason.contains("无权限")
                        || (job.row["subscription"] == true && reason.contains("禁止保存"))
                    {
                        Stop::Paused(reason.into())
                    } else if reason.contains("禁止保存") || reason == remote::DELETED {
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
        _worker: &mut Worker,
        job: &Job,
        mut receipt: Value,
        _start: Instant,
    ) -> Result<bool> {
        // Once published, keep the delivered path even when a matching digest
        // appears concurrently. Only explicit, confirmed cleanup may unlink it.
        if let Some(fields) = receipt.as_object_mut() {
            fields.remove("cleanup");
        }
        if !self
            .db
            .complete_job(job.clone(), receipt.clone())
            .map_err(|_| "回执写入失败")?
        {
            return Ok(false);
        }
        record_event(self.data, Action::Completed);
        // Never expose the internal reuse fence to the webview. Index failure
        // does not roll back a completed transfer: P5 revisits missing entries.
        if let Some(fields) = receipt.as_object_mut() {
            fields.remove("sharing_generation");
        }
        if let Some(root) = self.root.to_str() {
            let _ = self.db.index_completed(job.account, root, job.id);
        }
        self.events.send(receipt).map_err(|_| "窗口已关闭")?;
        Ok(true)
    }
}

#[cfg(test)]
#[test]
fn volume_batch_warning_pause_before_send_then_recover() {
    use crate::storage::volume::{GIB, Lease};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("media");
    let data = tmp.path().join("app");
    std::fs::create_dir_all(root.join("-10")).unwrap();
    std::fs::create_dir(&data).unwrap();
    let dir = root.to_str().unwrap();
    let db = Store::open(&data.join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let rows=(1..=2).map(|n|{
        let path=format!("-10/{n}_photo_{n}.jpg");
        json!({"peer":"-10","message_id":n,"media_id":format!("photo:{n}"),"size":3,"path":path})
    }).collect();
    db.enqueue(1, dir.into(), rows).unwrap();
    for row in db.queue_rows(1, dir.to_owned()).unwrap() {
        std::fs::write(
            root.join(row["path"].as_str().unwrap()),
            row["message"].to_string().repeat(3),
        )
        .unwrap();
    }
    let notices = Arc::new(Mutex::new(Vec::new()));
    let sink = notices.clone();
    let events = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(body) = body {
            let event: Value = serde_json::from_str(&body).unwrap();
            if let Some(code) = event["disk"].as_str() {
                sink.lock().unwrap().push(code.to_string());
            }
        }
        Ok(())
    });
    let batch = Batch {
        db: &db,
        root: &root,
        data: &data,
        user: 1,
        events: &events,
    };
    let mut worker = crate::ipc::tests::open("batchQuota").unwrap();
    let outcome = batch
        .run_with(&mut worker, 2, |db, root, data, row| {
            disk::Guard::build(db, root, data, row, |db, path, n| {
                Lease::with_probe(db, path, n, |_| Ok(("batch-pressure".into(), 5 * GIB + 5)))
            })
        })
        .unwrap()
        .unwrap();
    assert_eq!(outcome.completed, 1);
    assert_eq!(*notices.lock().unwrap(), ["warning", "paused"]);
    assert_eq!(db.quota(1, None).unwrap()["today"], 3);
    let rows = db.queue_rows(1, dir.into()).unwrap();
    assert_eq!(rows.iter().filter(|r| r["spaceBlocked"] == true).count(), 1);
    assert!(db.claim_next(1, dir.into()).unwrap().is_none());
    let candidate = db.space_candidates(1, dir.into()).unwrap().pop().unwrap();
    assert!(db.clear_space(candidate, dir.into()).unwrap());
    assert_eq!(
        batch
            .run_scoped(&mut worker, 2, disk::test_guard, true, || (true, false))
            .unwrap()
            .unwrap()
            .completed,
        1
    );
    assert!(
        db.queue_rows(1, dir.into())
            .unwrap()
            .iter()
            .all(|r| r["state"] == "completed")
    );
}

#[cfg(test)]
mod subscription_tests;

#[cfg(test)]
mod delivery_tests;
