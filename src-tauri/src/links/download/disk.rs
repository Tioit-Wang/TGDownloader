use super::*;
use crate::storage::volume::{self, LOST, LOW, Lease, Report, UNKNOWN};
use crate::workspace::inspect;

pub(super) fn pause(reason: &str) -> bool {
    matches!(
        reason,
        LOW | LOST | UNKNOWN | "目录失效" | "目标文件存在，不会覆盖"
    )
}

// Mounted children need not be on the root volume; check each output.
pub(super) fn preflight(db: &Store, user: i64, root: &str, data: &Path) -> Result<()> {
    if inspect(Path::new(root), data).is_err() {
        let path = root.to_owned();
        db.call(move|conn|{
            conn.execute("UPDATE tasks SET state='paused',reason=? WHERE account=? AND root=? AND write_authorized=1 AND state IN ('waiting','cooldown')",rusqlite::params![LOST,user,path])?;Ok(())
        }).map_err(|_|"记录磁盘暂停失败")?;
        return Err(LOST);
    }
    recover(db, user, root, data)
}

fn destination(root: &Path, row: &Value) -> Result<PathBuf> {
    let relative = Path::new(row["path"].as_str().ok_or(LOST)?);
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(LOST);
    }
    let path = root.join(relative);
    let base = root.canonicalize().map_err(|_| LOST)?;
    for p in path.ancestors() {
        match p.symlink_metadata() {
            Ok(_) if p.canonicalize().map_err(|_| LOST)?.starts_with(&base) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return Err(LOST),
        }
    }
    Err(LOST)
}

fn vacant(root: &Path, relative: &str) -> Result<()> {
    if crate::storage::queue::occupied(root, relative).map_err(|_| LOST)? {
        return Err("目标文件存在，不会覆盖");
    }
    Ok(())
}

pub(super) struct Guard<'a> {
    db: &'a Store,
    root: &'a Path,
    data: &'a Path,
    target: PathBuf,
    lease: Lease,
    state: Report,
    warned: bool,
    offset: u64,
    before_send: Option<String>,
}
impl<'a> Guard<'a> {
    pub(super) fn new(db: &'a Store, root: &'a Path, data: &'a Path, row: &Value) -> Result<Self> {
        let relative = row["path"].as_str().ok_or(LOST)?;
        vacant(root, relative)?;
        let mut guard = Self::build(db, root, data, row, Lease::acquire)?;
        guard.before_send = Some(relative.to_owned());
        Ok(guard)
    }
    pub(super) fn build(
        db: &'a Store,
        root: &'a Path,
        data: &'a Path,
        row: &Value,
        acquire: impl FnOnce(&Store, &Path, u64) -> Result<(Lease, Report)>,
    ) -> Result<Self> {
        let target = root.canonicalize().map_err(|_| LOST)?;
        let output = destination(root, row)?;
        // IPC progress is not proof of durability. The engine revalidates
        // partial files; reserve full replay before handing the job to it.
        let (lease, state) = acquire(db, &output, row["size"].as_u64().ok_or(UNKNOWN)?)?;
        inspect(root, data).map_err(|_| LOST)?;
        Ok(Self {
            db,
            root,
            data,
            target,
            lease,
            state,
            warned: false,
            offset: 0,
            before_send: None,
        })
    }
    fn check(&self) -> Result<Report> {
        if self.root.canonicalize().map_err(|_| LOST)? != self.target || !self.root.is_dir() {
            return Err(LOST);
        }
        self.lease.check(self.db, 0)
    }
    pub(super) fn poll(&mut self) -> Result<()> {
        self.state = self.check()?;
        // The first poll is immediately before IPC send. Once sent the engine
        // may have legitimately published the file before its terminal arrives.
        if let Some(relative) = self.before_send.take() {
            vacant(self.root, &relative)?;
        }
        Ok(())
    }
    pub(super) fn progress(&mut self, bytes: u64) -> Result<()> {
        if bytes < self.offset {
            return Err(UNKNOWN);
        }
        self.lease.written(bytes - self.offset)?;
        self.offset = bytes;
        Ok(())
    }
    pub(super) fn warn(&mut self, id: i64, size: u64, events: &Channel<Value>) {
        if self.state.warning && !self.warned {
            let _=events.send(json!({"at":id,"bytes":self.offset,"total":size,"disk":"warning","volumeStatus":self.state}));
            self.warned = true;
        }
    }
    pub(super) fn failure(&self, reason: &'static str) -> &'static str {
        if pause(reason)
            || matches!(
                reason,
                PLATFORM_WAIT | "任务已停止" | crate::workspace::EXPIRED
            )
        {
            return reason;
        }
        if let Err(e) = self.check() {
            return e;
        }
        if inspect(self.root, self.data).is_err() {
            LOST
        } else {
            reason
        }
    }
}

#[cfg(test)]
const FLOOR: u64 = 5 * volume::GIB;
#[cfg(test)]
fn capacity(free: u64, needed: u64) -> Result<()> {
    if volume::report(String::new(), free, FLOOR, 0, needed).allowed {
        Ok(())
    } else {
        Err(LOW)
    }
}
#[cfg(test)]
pub(super) fn test_guard<'a>(
    db: &'a Store,
    root: &'a Path,
    data: &'a Path,
    row: &Value,
) -> Result<Guard<'a>> {
    Guard::build(db, root, data, row, |db, path, n| {
        Lease::with_probe(db, path, n, |_| Ok(("fixture".into(), FLOOR + 1024)))
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_poll_rejects_output_claimed_while_reserving_quota() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("app");
        let root = dir.path().join("media");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(&root).unwrap();
        let db = Store::open(&data.join("tasks.db")).unwrap();
        let row = json!({"path":"target.mp4","size":3});
        vacant(&root, "target.mp4").unwrap();
        let mut guard = test_guard(&db, &root, &data, &row).unwrap();
        guard.before_send = Some("target.mp4".into());
        let path = root.join("target.mp4");
        std::thread::scope(|s| {
            s.spawn(|| std::fs::write(&path, b"old").unwrap());
        });
        assert_eq!(guard.poll(), Err("目标文件存在，不会覆盖"));
        assert_eq!(std::fs::read(path).unwrap(), b"old");
    }

    #[test]
    fn disk_boundary_and_silent_cancel() {
        assert_eq!(capacity(FLOOR + 123, 123), Ok(()));
        assert_eq!(capacity(FLOOR + 122, 123), Err(LOW));
        assert_eq!(capacity(1, u64::MAX), Err(LOW));
        let mut w = crate::ipc::tests::open("silent").unwrap();
        let mut polls = 0;
        let result = transfer(
            &mut w,
            &json!({}),
            || {
                polls += 1;
                if polls >= 3 {
                    capacity(FLOOR - 1, 0)
                } else {
                    Ok(())
                }
            },
            |_| panic!(),
        );
        assert_eq!(result, Err(LOW));
        assert!(pause(LOW));
        assert_eq!(polls, 3);
    }
    #[test]
    fn disk_missing_root_isolated_pause_resume_preserves_old_file() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let root = tmp.path().join("media");
        let moved = tmp.path().join("offline");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(&root).unwrap();
        let file = root.join("old.jpg");
        std::fs::write(&file, b"original").unwrap();
        let path = root.to_str().unwrap();
        let db = Store::open(&data.join("db")).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        for (i, p) in [(1, path), (2, "other")] {
            db.enqueue(1,p.into(),vec![json!({"peer":"-7","message_id":i,"media_id":"photo:1","size":8,"path":"old.jpg"})]).unwrap();
        }
        let mut guard = test_guard(&db, &root, &data, &json!({"size":8,"path":"old.jpg"})).unwrap();
        std::fs::rename(&root, &moved).unwrap();
        assert_eq!(guard.poll(), Err(LOST));
        assert_eq!(preflight(&db, 1, path, &data), Err(LOST));
        let row = &db.queue_rows(1, path.into()).unwrap()[0];
        assert_eq!(row["state"], "paused");
        assert_eq!(row["reason"], LOST);
        assert_eq!(
            db.queue_rows(1, "other".into()).unwrap()[0]["state"],
            "waiting"
        );
        std::fs::rename(moved, &root).unwrap();
        inspect(&root, &data).unwrap();
        assert!(
            db.control(1, row["id"].as_i64().unwrap(), Control::Resume)
                .unwrap()
        );
        let job = db.claim_next(1, path.into()).unwrap().unwrap();
        let reply = json!({"bytes":8,"reused_bytes":0,"sha256":"0".repeat(64)});
        assert!(verify(&root, &job.row, &reply).is_err());
        assert_eq!(std::fs::read(file).unwrap(), b"original");
    }
}

pub(super) fn recover(db: &Store, user: i64, root: &str, data: &Path) -> Result<()> {
    recover_with(db, user, root, data, |db, target, n| {
        volume::status(db, target, n).map(|r| r.allowed)
    })
}
fn recover_with(
    db: &Store,
    user: i64,
    root: &str,
    data: &Path,
    can_write: impl Fn(&Store, &Path, u64) -> Result<bool>,
) -> Result<()> {
    let candidates = db
        .space_candidates(user, root.into())
        .map_err(|_| "读取空间暂停失败")?;
    if candidates.is_empty() || inspect(Path::new(root), data).is_err() {
        return Ok(());
    }
    for job in candidates {
        let Ok(target) = destination(Path::new(root), &job.row) else {
            continue;
        };
        let Some(size) = job.row["size"].as_u64() else {
            continue;
        };
        if can_write(db, &target, size) == Ok(true) {
            db.clear_space(job, root.into())
                .map_err(|_| "更新空间暂停失败")?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn space_restart_combined_pauses_revocation_and_checkpoint() {
    use std::io::Write;
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let root = tmp.path().join("media");
    std::fs::create_dir(&data).unwrap();
    std::fs::create_dir(&root).unwrap();
    let dir = root.to_str().unwrap();
    let db = Store::open(&data.join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let rows=(1..=5).map(|n|json!({"peer":"-7","message_id":n,"media_id":"photo:1","size":3,"path":format!("{n}.jpg")})).collect();
    db.enqueue(1, dir.into(), rows).unwrap();
    let rows = db.queue_rows(1, dir.into()).unwrap();
    let first = rows.iter().find(|r| r["message"] == 1).unwrap();
    let file = root.join(first["path"].as_str().unwrap());
    std::fs::write(&file, b"ab").unwrap();
    let mut jobs = vec![];
    for _ in 0..5 {
        let job = db.claim_next(1, dir.into()).unwrap().unwrap();
        assert!(db.pause_space(&job, 2).unwrap());
        jobs.push(job);
    }
    let stale = db.space_candidates(1, dir.into()).unwrap();
    assert!(db.control(1, jobs[1].id, Control::Pause).unwrap());
    assert!(db.control(1, jobs[4].id, Control::Cancel).unwrap());
    db.call(|db|{db.execute_batch("UPDATE tasks SET write_authorized=0 WHERE message=3; UPDATE tasks SET available=unixepoch()+3600 WHERE message=4;")?;Ok(())}).unwrap();
    for job in stale.into_iter().filter(|j| j.id != jobs[0].id) {
        assert!(!db.clear_space(job, dir.into()).unwrap());
    }
    db.scan_wait(1, 60).unwrap();
    drop(db);
    let db = Store::open(&data.join("db")).unwrap();
    assert!(db.space_candidates(1, dir.into()).unwrap().is_empty());
    db.call(|db| {
        db.execute("DELETE FROM platform_wait", [])?;
        Ok(())
    })
    .unwrap();
    recover_with(&db, 1, dir, &data, |_, _, _| Err(UNKNOWN)).unwrap();
    assert!(db.claim_next(1, dir.into()).unwrap().is_none());
    db.call(|c|{c.execute("INSERT INTO tracked_groups(account,peer,dialog,sort_key,permission) VALUES(1,-7,'{}',1,'unknown')",[])?;Ok(())}).unwrap();
    assert!(db.space_candidates(1, dir.into()).unwrap().is_empty());
    db.call(|c| {
        c.execute("UPDATE tracked_groups SET permission='allowed'", [])?;
        Ok(())
    })
    .unwrap();
    let moved = tmp.path().join("offline");
    std::fs::rename(&root, &moved).unwrap();
    recover_with(&db, 1, dir, &data, |_, _, _| Ok(true)).unwrap();
    assert!(db.claim_next(1, dir.into()).unwrap().is_none());
    std::fs::rename(&moved, &root).unwrap();
    recover_with(&db, 1, dir, &data, |_, _, n| {
        capacity(FLOOR + 10, n).map(|_| true)
    })
    .unwrap();
    let rows = db.queue_rows(1, dir.into()).unwrap();
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|r| r["spaceOffset"] == 2));
    assert!(
        rows.iter()
            .any(|r| r["userBlocked"] == true && r["spaceBlocked"] == true)
    );
    assert!(
        rows.iter()
            .any(|r| r["writeAuthorized"] == false && r["state"] == "paused")
    );
    let job = db.claim_next(1, dir.into()).unwrap().unwrap();
    assert_eq!(job.id, jobs[0].id);
    assert!(db.claim_next(1, dir.into()).unwrap().is_none());
    assert_eq!(std::fs::read(&file).unwrap(), b"ab");
    std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap()
        .write_all(b"c")
        .unwrap();
    let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    verify(
        &root,
        &job.row,
        &json!({"bytes":3,"reused_bytes":2,"sha256":hash}),
    )
    .unwrap();
    println!(
        "A3: 5 paused at 2; user/revoked/wait/cancel excluded; unknown/offline claimed=0; after restart eligible=1; fixture 2->3 sha256={hash}"
    );
}
