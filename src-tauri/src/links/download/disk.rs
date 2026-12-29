use super::*;
use crate::workspace::inspect;
const FLOOR: u64 = 50_000_000_000;
const LOW: &str = "磁盘空间不足，需额外保留 50 GB";
const LOST: &str = "媒体目录失效或不可写，请检查后继续";
fn capacity(free: u64, needed: u64) -> Result<()> {
    if free
        .checked_sub(needed)
        .is_some_and(|remaining| remaining >= FLOOR)
    {
        Ok(())
    } else {
        Err(LOW)
    }
}
pub(super) fn pause(reason: &str) -> bool {
    matches!(reason, LOW | LOST | "目录失效" | "目标文件存在，不会覆盖")
}
pub(super) fn preflight(db: &Store, user: i64, root: &str, data: &Path) -> Result<()> {
    let check = inspect(Path::new(root), data)
        .map_err(|_| LOST)
        .and_then(|free| capacity(free, 0));
    if let Err(reason) = check {
        let path = root.to_owned();
        db.call(move|conn|{
 conn.execute("UPDATE tasks SET state='paused',reason=? WHERE account=? AND root=? AND state IN ('waiting','cooldown')",rusqlite::params![reason,user,path])?;Ok(())
 }).map_err(|_|"记录磁盘暂停失败")?;
    }
    check
}
pub(super) struct Guard<'a> {
    root: &'a Path,
    data: &'a Path,
    target: PathBuf,
    last: Instant,
    space: fn(u64) -> u64,
}
impl<'a> Guard<'a> {
    pub(super) fn new(root: &'a Path, data: &'a Path, needed: u64) -> Result<Self> {
        Self::with_space(root, data, needed, |free| free)
    }
    fn with_space(
        root: &'a Path,
        data: &'a Path,
        needed: u64,
        space: fn(u64) -> u64,
    ) -> Result<Self> {
        let target = root.canonicalize().map_err(|_| LOST)?;
        let free = space(inspect(root, data).map_err(|_| LOST)?);
        capacity(free, needed)?;
        Ok(Self {
            root,
            data,
            target,
            last: Instant::now(),
            space,
        })
    }
    fn check(&self) -> Result<()> {
        if self.root.canonicalize().map_err(|_| LOST)? != self.target || !self.root.is_dir() {
            return Err(LOST);
        }
        let free = fs2::available_space(self.root).map_err(|_| LOST)?;
        capacity((self.space)(free), 0)
    }
    pub(super) fn poll(&mut self) -> Result<()> {
        if self.last.elapsed() >= Duration::from_millis(500) {
            self.check()?;
            self.last = Instant::now();
        }
        Ok(())
    }
    pub(super) fn failure(&self, reason: &'static str) -> &'static str {
        if pause(reason) || matches!(reason, PLATFORM_WAIT | "任务已停止") {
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
// The synthetic batch tests create only a few bytes. CI disks may have <50 GB free.
#[cfg(test)]
pub(super) fn test_guard<'a>(root: &'a Path, data: &'a Path, needed: u64) -> Result<Guard<'a>> {
    Guard::with_space(root, data, needed, |_| FLOOR + 1024)
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let mut guard = Guard {
            root: &root,
            data: &data,
            target: root.canonicalize().unwrap(),
            last: Instant::now() - Duration::from_secs(1),
            space: |free| free,
        };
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
