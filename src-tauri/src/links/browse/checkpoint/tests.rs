use super::*;
use serde_json::json;
use std::{fs, io::Write, time::Duration};

fn row(size: u64) -> Value {
    json!({"peer":"-42", "message_id":123, "media_id":"document:-99", "size":size})
}

#[test]
fn independent_v2_vectors() {
    #[cfg(windows)]
    let (path, stem) = (
        r"\\?\C:\TEST\Movie.MP4",
        "c9dad7c19107e16acec966a70779c26fadf03208d8bd8948a124e52a0fce8dd0",
    );
    #[cfg(unix)]
    let (path, stem) = (
        "/TEST/Movie.MP4",
        "c8acd255be24b4e3aff695f729bb30df7558358fe3cad2d270a4f7967ef53faf",
    );
    let (key, size) = identity(Path::new(path), 7, &row(999)).unwrap();
    assert_eq!(
        names(&key, size, 256 << 10),
        [
            format!(".tdl-{stem}.part"),
            format!(".tdl-{stem}.sha256.part")
        ]
    );
}

struct Fixture {
    _dir: tempfile::TempDir,
    dest: PathBuf,
    data: PathBuf,
    hashes: PathBuf,
    row: Value,
}

impl Fixture {
    fn new(block: u64, size: u64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("Movie.MP4");
        let stable = dir.path().canonicalize().unwrap().join("Movie.MP4");
        let row = row(size);
        let (key, _) = identity(&stable, 7, &row).unwrap();
        let [data, hashes] = names(&key, size, block).map(|name| dest.with_file_name(name));
        let mut file = File::create(&data).unwrap();
        let mut table = File::create(&hashes).unwrap();
        for start in (0..size).step_by(block as usize) {
            let mut buf = vec![0; block.min(size - start) as usize];
            for (i, chunk) in buf.chunks_mut(CHUNK as usize).enumerate() {
                chunk.fill((start / CHUNK + i as u64 + 1) as u8);
            }
            file.write_all(&buf).unwrap();
            table.write_all(&Sha256::digest(buf)).unwrap();
        }
        Self {
            _dir: dir,
            dest,
            data,
            hashes,
            row,
        }
    }

    fn open(&self) -> Option<Checkpoint> {
        open(&self.dest, 7, &self.row)
    }
}

fn patch(path: &Path, offset: u64, bytes: &[u8]) {
    let mut f = File::options().write(true).open(path).unwrap();
    f.seek(SeekFrom::Start(offset)).unwrap();
    f.write_all(bytes).unwrap();
    let modified = f.metadata().unwrap().modified().unwrap();
    f.set_modified(modified + Duration::from_secs(2)).unwrap();
}

#[test]
fn aligned_slices_and_short_tail_for_all_transfer_sizes() {
    let size = CHUNK * 5 + 13;
    for block in [CHUNK, 2 * CHUNK, 4 * CHUNK] {
        let f = Fixture::new(block, size);
        let cp = f.open().unwrap();
        for i in 0..6 {
            let bytes = cp.read(i * CHUNK).unwrap();
            assert_eq!(bytes.len(), if i == 5 { 13 } else { CHUNK as usize });
            assert!(bytes.iter().all(|&b| b == i as u8 + 1));
        }
        for offset in [1, CHUNK - 1, size, 6 * CHUNK, u64::MAX] {
            assert!(cp.read(offset).is_none());
        }
        assert_eq!(cp.ranges(), [[0, size]]);
    }
}

#[test]
fn cached_ranges_never_authorize_damaged_siblings() {
    let f = Fixture::new(CHUNK * 4, CHUNK * 4);
    let cp = f.open().unwrap();
    assert_eq!(cp.ranges(), [[0, CHUNK * 4]]);
    patch(&f.data, CHUNK * 3, &[0]);
    assert!(cp.read(0).is_none());
    assert!(cp.ranges().is_empty());
    patch(&f.data, CHUNK * 3, &[4]);
    assert_eq!(cp.ranges(), [[0, CHUNK * 4]]);
}

#[test]
fn zero_wrong_and_torn_slots_are_holes_until_repaired() {
    let size = 4 * CHUNK + 5;
    let f = Fixture::new(CHUNK, size);
    let cp = f.open().unwrap();
    let table = fs::read(&f.hashes).unwrap();
    patch(&f.hashes, 32, &[0; 32]);
    patch(&f.hashes, 96, &[1; 32]);
    assert_eq!(
        cp.ranges(),
        [[0, CHUNK], [2 * CHUNK, 3 * CHUNK], [4 * CHUNK, size]]
    );
    for i in [1, 3] {
        assert!(cp.read(i * CHUNK).is_none());
    }
    fs::write(&f.hashes, &table[..table.len() - 1]).unwrap();
    assert_eq!(cp.ranges(), [[0, 4 * CHUNK]]);
    assert!(cp.read(4 * CHUNK).is_none());
    fs::write(&f.hashes, table).unwrap();
    assert_eq!(cp.ranges(), [[0, size]]);
    File::options()
        .write(true)
        .open(&f.data)
        .unwrap()
        .set_len(CHUNK + 1)
        .unwrap();
    assert_eq!(cp.ranges(), [[0, CHUNK]]);
    assert!(cp.read(CHUNK).is_none());
}

#[test]
fn rename_and_replace_are_not_stale_hits() {
    let f = Fixture::new(CHUNK, 9);
    let cp = f.open().unwrap();
    assert_eq!(cp.ranges(), [[0, 9]]);
    fs::rename(&f.data, &f.dest).unwrap();
    assert!(cp.read(0).is_none());
    assert!(cp.ranges().is_empty());
    assert!(f.open().is_none());
    fs::write(&f.data, [0; 9]).unwrap();
    assert!(cp.ranges().is_empty());
    assert!(cp.read(0).is_none());
    fs::remove_file(&f.hashes).unwrap();
    assert!(f.open().is_none());
}

#[test]
fn strict_binding_and_conflicts() {
    let f = Fixture::new(CHUNK, 9);
    assert!(open(&f.dest, 8, &f.row).is_none());
    assert!(open(&f.dest.with_file_name("other"), 7, &f.row).is_none());
    for (field, value) in [
        ("peer", json!("-042")),
        ("peer", json!(-42)),
        ("message_id", json!(0)),
        ("message_id", json!(1u64 << 32)),
        ("size", json!(0)),
        ("size", json!((8u64 << 30) + 1)),
        ("media_id", json!("document:+99")),
        ("media_id", json!("video:-99")),
    ] {
        let mut bad = f.row.clone();
        bad[field] = value;
        assert!(identity(&f.dest, 7, &bad).is_none());
    }
    let cp = f.open().unwrap();
    let (key, size) = identity(&cp.dest, 7, &f.row).unwrap();
    let extra = names(&key, size, 2 * CHUNK);
    fs::write(f.dest.with_file_name(&extra[0]), []).unwrap();
    assert!(f.open().is_none());
}

#[test]
fn both_files_reject_hard_links_even_after_open() {
    let f = Fixture::new(CHUNK, 9);
    let cp = f.open().unwrap();
    for path in [&f.data, &f.hashes] {
        fs::hard_link(path, &f.dest).unwrap();
        assert!(f.open().is_none());
        assert!(cp.read(0).is_none());
        assert!(cp.ranges().is_empty());
        fs::remove_file(&f.dest).unwrap();
        assert_eq!(cp.read(0).unwrap(), [1; 9]);
    }
}

#[test]
fn symlinks_are_not_partials() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_file as symlink;
    let f = Fixture::new(CHUNK, 9);
    let cp = f.open().unwrap();
    fs::rename(&f.data, &f.dest).unwrap();
    let result = symlink(&f.dest, &f.data);
    #[cfg(windows)]
    if matches!(&result, Err(e) if e.raw_os_error() == Some(1314)) {
        return;
    }
    result.unwrap();
    assert!(f.open().is_none());
    assert!(cp.read(0).is_none());
}

#[test]
fn startup_readers_are_independent_of_scan_and_each_other() {
    let f = Fixture::new(CHUNK * 2, CHUNK * 3 + 1);
    let cp = f.open().unwrap();
    std::thread::scope(|scope| {
        let lock = cp.scan.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        for i in 0..4 {
            let tx = tx.clone();
            let cp = &cp;
            scope.spawn(move || {
                let bytes = cp.read(i * CHUNK).unwrap();
                tx.send(bytes.iter().all(|&v| v == i as u8 + 1)).unwrap();
            });
        }
        for _ in 0..4 {
            assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap());
        }
        drop(lock);
    });
}

#[test]
fn scan_is_bounded_and_tail_is_readable_before_discovery() {
    let size = SCAN_BYTES + 7;
    let f = Fixture::new(CHUNK, size);
    let cp = f.open().unwrap();
    assert_eq!(cp.ranges(), [[0, SCAN_BYTES]]);
    assert_eq!(cp.read(SCAN_BYTES).unwrap().len(), 7);
    assert_eq!(cp.ranges(), [[0, size]]);
    assert_eq!(cp.ranges(), [[0, size]]);
}

#[cfg(windows)]
#[test]
fn locked_writer_then_pause() {
    let f = Fixture::new(CHUNK, 9);
    let cp = f.open().unwrap();
    let writer = File::options()
        .read(true)
        .write(true)
        .open(&f.hashes)
        .unwrap();
    writer.try_lock().unwrap();
    assert!(cp.read(0).is_none());
    assert!(cp.ranges().is_empty());
    drop(writer);
    assert_eq!(cp.read(0).unwrap(), [1; 9]);
    assert_eq!(cp.ranges(), [[0, 9]]);
}
