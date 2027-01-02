//! Shared sealed preview blocks. V2 has no age or capacity eviction; V1 slots
//! remain readable. Names are locators only, never proof of media identity.
use super::video_part::PART;
use crate::{Result, dpapi};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tdl_rust::user::canonical;

// Only used to locate existing V1 records.
const SLOTS: u64 = 512;
const MAX_RECORD: u64 = PART + 4096;
type Hits = Vec<(u64, Vec<u8>)>;

fn cache_dir(dir: &Path, create: bool) -> Option<PathBuf> {
    let path = dir.join(".preview-v2");
    if create && !path.exists() {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.create(&path)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return None;
        }
    }
    let meta = path.symlink_metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    meta.is_dir().then_some(path)
}

#[derive(Clone, Copy)]
pub(super) struct Media {
    key: [u8; 32],
    size: u64,
}

impl Media {
    pub fn new(account: i64, peer: &str, message: i32, media: &str, size: u64) -> Option<Self> {
        let document = canonical(media.strip_prefix("document:")?).ok()?;
        if account <= 0 || message <= 0 || document <= 0 || size == 0 || size > 8u64 << 30 {
            return None;
        }
        let mut hash = Sha256::new();
        hash.update(b"preview-document-v1\0");
        hash.update(account.to_le_bytes());
        hash.update(canonical(peer).ok()?.to_le_bytes());
        hash.update(message.to_le_bytes());
        hash.update(document.to_le_bytes());
        hash.update(size.to_le_bytes());
        Some(Self {
            key: hash.finalize().into(),
            size,
        })
    }

    fn block(&self, dir: &Path, offset: u64) -> Option<Block> {
        if offset >= self.size || !offset.is_multiple_of(PART) {
            return None;
        }
        let id = Sha256::new()
            .chain_update(self.key)
            .chain_update(offset.to_le_bytes())
            .finalize();
        Some(Block {
            path: dir.join(".preview-v2").join(format!("{id:x}")),
            id: id.into(),
            len: (self.size - offset).min(PART) as usize,
        })
    }

    fn legacy(&self, dir: &Path, offset: u64) -> Option<Block> {
        let mut block = self.block(dir, offset)?;
        let base = u64::from_le_bytes(self.key[..8].try_into().ok()?);
        let slot = base.wrapping_add(offset / PART) % SLOTS;
        block.path = dir.join(format!(".preview-v1-{slot:03x}"));
        Some(block)
    }

    pub async fn store(self, dir: &Path, offset: u64, data: &[u8]) {
        let Some(block) = self.block(dir, offset) else {
            return;
        };
        if block.len != data.len() {
            return;
        }
        let data = data.to_vec();
        let dir = dir.to_owned();
        let _ = tokio::task::spawn_blocking(move || {
            cache_dir(&dir, true)?;
            block.write(&data)
        })
        .await;
    }

    pub async fn lookup(self, dir: &Path, offset: u64, len: usize) -> Hits {
        let Some(end) = offset.checked_add(len as u64).filter(|n| *n <= self.size) else {
            return vec![];
        };
        let dir = dir.to_owned();
        tokio::task::spawn_blocking(move || {
            let current = cache_dir(&dir, false);
            (offset..end)
                .step_by(PART as usize)
                .filter_map(|at| {
                    let block = self.block(&dir, at)?;
                    if block.len as u64 > end - at {
                        return None;
                    }
                    let bytes = current
                        .as_ref()
                        .and_then(|_| block.read())
                        .or_else(|| self.legacy(&dir, at)?.read())?;
                    Some((at, bytes))
                })
                .collect()
        })
        .await
        .unwrap_or_default()
    }
}

struct Block {
    path: PathBuf,
    id: [u8; 32],
    len: usize,
}

impl Block {
    fn digest(&self, bytes: &[u8]) -> [u8; 32] {
        Sha256::new()
            .chain_update(self.id)
            .chain_update(bytes)
            .finalize()
            .into()
    }

    fn write(&self, bytes: &[u8]) -> Option<()> {
        self.write_with(bytes, tdl_rust::reserve::acquire)
    }

    fn write_with<P>(
        &self,
        bytes: &[u8],
        acquire: impl FnOnce(&File, u64) -> Result<P>,
    ) -> Option<()> {
        let plain = [&self.digest(bytes)[..], bytes].concat();
        let sealed = dpapi::protect(&plain).ok()?;
        if sealed.len() + self.id.len() > MAX_RECORD as usize {
            return None;
        }
        // Stage beside the slot. A refusal, collision or failed write must not
        // evict an existing record. Never truncate a pre-existing staging file.
        if let Ok(meta) = self.path.symlink_metadata() {
            if !meta.is_file() {
                return None;
            }
        }
        let mut opts = File::options();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let tmp = self.path.with_extension("pending");
        let mut file = opts.write(true).create_new(true).open(&tmp).ok()?;
        let record = [&self.id[..], &sealed].concat();
        let written = acquire(&file, record.len() as u64)
            .ok()
            .and_then(|_permit| file.write_all(&record).ok());
        drop(file);
        if written.is_some() && fs::rename(&tmp, &self.path).is_ok() {
            return Some(());
        }
        let _ = fs::remove_file(tmp);
        None
    }

    fn read(&self) -> Option<Vec<u8>> {
        let meta = self.path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_RECORD {
            return None;
        }
        let mut file = File::open(&self.path).ok()?;
        let mut id = [0; 32];
        file.read_exact(&mut id).ok()?;
        if id != self.id {
            return None;
        }
        let mut sealed = Vec::new();
        file.take(MAX_RECORD + 1).read_to_end(&mut sealed).ok()?;
        if sealed.len() as u64 + 32 != meta.len() {
            return None;
        }
        self.verify(&dpapi::unprotect(&sealed).ok()?)
    }

    fn verify(&self, plain: &[u8]) -> Option<Vec<u8>> {
        if plain.len() != 32 + self.len {
            return None;
        }
        let (digest, bytes) = plain.split_at(32);
        (digest == self.digest(bytes)).then(|| bytes.to_vec())
    }
}

// Preserve the original single RPC on a cold miss. On a partial hit fetch
// only aligned missing blocks, leaving whole-file verification to transfer.
pub(super) async fn assemble<F, Fut>(
    hits: Hits,
    offset: u64,
    len: usize,
    remote: F,
) -> Result<Vec<u8>>
where
    F: Fn(u64, usize) -> Fut,
    Fut: Future<Output = Result<Vec<u8>>>,
{
    if hits.is_empty() {
        return remote(offset, len).await;
    }
    let mut hits = hits.into_iter().peekable();
    let mut result = Vec::with_capacity(len);
    while result.len() < len {
        let at = offset + result.len() as u64;
        let n = (len - result.len()).min(PART as usize);
        let bytes = match hits.next_if(|(pos, _)| *pos == at) {
            Some((_, data)) => data,
            None => remote(at, n).await?,
        };
        if bytes.len() != n {
            return Err("size_mismatch");
        }
        result.extend(bytes);
    }
    Ok(result)
}

// Per-engine download -> playback handoff, after live source validation.
// One engine service per active account. Allocate only on demand and evict by
// last access. Every entry holds at most PART bytes, including short tails.
type Key = ([u8; 32], u64);
#[derive(Default)]
struct Memory {
    clock: u64,
    data: std::collections::HashMap<Key, (u64, Vec<u8>)>,
    order: std::collections::BTreeMap<u64, Key>,
}

pub(super) struct DownloadWindow {
    limit: usize,
    blocks: std::sync::Mutex<Memory>,
    gates: Box<[tokio::sync::Mutex<()>]>,
}

impl Default for DownloadWindow {
    fn default() -> Self {
        Self {
            limit: ((2_u64 << 30) / PART) as usize,
            blocks: Default::default(),
            gates: (0..1024).map(|_| tokio::sync::Mutex::new(())).collect(),
        }
    }
}
impl DownloadWindow {
    // Lock overlapping fills in a stable order; cancellation drops all guards.
    pub async fn claim(
        &self,
        media: Media,
        offset: u64,
        len: usize,
    ) -> Vec<tokio::sync::MutexGuard<'_, ()>> {
        let base = u16::from_le_bytes([media.key[0], media.key[1]]) as usize;
        let first = base + (offset / PART) as usize;
        let count = (offset % PART + len as u64).div_ceil(PART) as usize;
        let mut ids: Vec<_> = (0..count.min(self.gates.len()))
            .map(|i| (first + i) % self.gates.len())
            .collect();
        ids.sort_unstable();
        let mut guards = Vec::with_capacity(ids.len());
        for id in ids {
            guards.push(self.gates[id].lock().await);
        }
        guards
    }

    // Pacing happens before claim. A timed-out waiter must never fetch unlocked.
    pub async fn claim_preview(
        &self,
        media: Media,
        offset: u64,
        len: usize,
    ) -> Vec<tokio::sync::MutexGuard<'_, ()>> {
        tokio::time::timeout(
            std::time::Duration::from_secs(8),
            self.claim(media, offset, len),
        )
        .await
        .unwrap_or_default()
    }

    pub async fn lookup(&self, media: Media, dir: &Path, offset: u64, len: usize) -> Hits {
        let mut hits = vec![];
        let end = offset + len as u64;
        for at in (offset..end).step_by(PART as usize) {
            if let Some(data) = self.get(media, at) {
                if data.len() as u64 <= end - at {
                    hits.push((at, data));
                }
            }
        }
        if hits.len() != len.div_ceil(PART as usize) {
            for (at, bytes) in media.lookup(dir, offset, len).await {
                if let Err(i) = hits.binary_search_by_key(&at, |(pos, _)| *pos) {
                    hits.insert(i, (at, bytes));
                }
            }
        }
        hits
    }

    pub fn publish(&self, media: Media, offset: u64, data: &[u8]) {
        if !offset.is_multiple_of(PART)
            || offset >= media.size
            || data.len() as u64 > media.size - offset
        {
            return;
        }
        let Ok(mut blocks) = self.blocks.lock() else {
            return;
        };
        for (index, chunk) in data.chunks(PART as usize).enumerate() {
            let at = offset + index as u64 * PART;
            if chunk.len() as u64 != PART.min(media.size - at) {
                continue;
            }
            let key = (media.key, at);
            if let Some((old, _)) = blocks.data.remove(&key) {
                blocks.order.remove(&old);
            }
            if blocks.data.len() >= self.limit
                && let Some((_, victim)) = blocks.order.pop_first()
            {
                blocks.data.remove(&victim);
            }
            blocks.clock += 1;
            let stamp = blocks.clock;
            blocks.data.insert(key, (stamp, chunk.to_vec()));
            blocks.order.insert(stamp, key);
        }
    }

    pub fn get(&self, media: Media, offset: u64) -> Option<Vec<u8>> {
        let mut blocks = self.blocks.lock().ok()?;
        let key = (media.key, offset);
        blocks.clock += 1;
        let stamp = blocks.clock;
        let (old, bytes) = blocks.data.get_mut(&key)?;
        let old = std::mem::replace(old, stamp);
        let data = bytes.clone();
        blocks.order.remove(&old);
        blocks.order.insert(stamp, key);
        Some(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_download_window_is_bounded_and_version_scoped() {
        let mut window = DownloadWindow::default();
        assert_eq!(window.limit as u64 * PART, 2_u64 << 30);
        window.limit = 2;
        let media = sample(2 * PART + 3);
        window.publish(media, 0, &[1, 2]);
        assert!(window.get(media, 0).is_none());
        window.publish(media, 0, &vec![7; 2 * PART as usize]);
        assert_eq!(window.get(media, 0).unwrap().len(), PART as usize);
        window.publish(media, 2 * PART, &[7, 7, 7]);
        assert!(window.get(media, PART).is_none());
        assert_eq!(window.get(media, 2 * PART).unwrap(), [7, 7, 7]);
        assert!(window.get(sample(2 * PART), 0).is_none());
        let other = Media::new(1, "-2", 3, "document:5", media.size).unwrap();
        assert!(window.get(other, 0).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn slow_download_cannot_starve_a_seek() {
        let window = DownloadWindow::default();
        let media = sample(PART);
        let download = window.claim(media, 0, PART as usize).await;
        let started = tokio::time::Instant::now();
        assert!(
            window
                .claim_preview(media, 0, PART as usize)
                .await
                .is_empty()
        );
        assert_eq!(started.elapsed(), std::time::Duration::from_secs(8));
        drop(download);
        assert_eq!(window.claim_preview(media, 0, PART as usize).await.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_inflight_download_is_not_fetched_twice() {
        let window = DownloadWindow::default();
        let media = sample(PART);
        let n = PART as usize;
        let ((), data) = tokio::join!(biased;
            async {
                let _lock = window.claim(media, 0, n).await;
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                window.publish(media, 0, &vec![5; n]);
            },
            async {
                let _lock = window.claim_preview(media, 0, n).await;
                window.get(media, 0).expect("preview would repeat the network read")
            }
        );
        assert_eq!(data, vec![5; n]);
    }

    #[tokio::test]
    async fn overlapping_download_and_preview_share_one_fill() {
        let window = DownloadWindow::default();
        let media = sample(2 * PART);
        let n = PART as usize;
        let ((), bytes) = tokio::join!(biased;
            async {
                let _guards = window.claim(media, 0, 2*n).await;
                tokio::task::yield_now().await;
                window.publish(media, 0, &vec![42; 2*n]);
            },
            async {
                let _guards = window.claim(media, PART, n).await;
                let hits = window.lookup(media, Path::new("."), PART, n).await;
                assemble(hits, PART, n, |_, _| async { Err("duplicate_fetch") }).await.unwrap()
            }
        );
        assert_eq!(bytes, vec![42; n]);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn preview_then_play_then_download_reuses_memory_and_disk() {
        let dir = std::env::temp_dir().join(format!("cache-flow-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let n = PART as usize;
        let media = sample(10 * PART);
        let cache = DownloadWindow::default();
        media.store(&dir, 0, &vec![0; n]).await;
        let replay = cache.lookup(media, &dir, 0, n).await;
        assert_eq!(
            assemble(replay, 0, n, |_, _| async { Err("duplicate_preview") })
                .await
                .unwrap(),
            vec![0; n]
        );
        cache.publish(media, PART, &vec![1; n]);
        let hits = cache.lookup(media, &dir, 0, 10 * n).await;
        let fetched = std::cell::Cell::new(0);
        let file = assemble(hits, 0, 10 * n, |at, len| {
            assert!(at >= 2 * PART);
            fetched.set(fetched.get() + len);
            async move { Ok(vec![(at / PART) as u8; len]) }
        })
        .await
        .unwrap();
        assert_eq!(fetched.get(), 8 * n);
        assert!(
            file.chunks(n)
                .enumerate()
                .all(|(i, part)| part.iter().all(|&b| b == i as u8))
        );
        let held = cache.claim(media, PART, n).await;
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(10),
                cache.claim(media, 0, 2 * n)
            )
            .await
            .is_err()
        );
        drop(held);
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                cache.claim(media, 0, 2 * n)
            )
            .await
            .is_ok()
        );
        fs::remove_dir_all(dir).unwrap();
    }

    fn sample(size: u64) -> Media {
        Media::new(1, "-2", 3, "document:4", size).unwrap()
    }

    #[test]
    fn isolation_and_slot_wrap() {
        let size = SLOTS * PART + 9;
        let dir = Path::new(".");
        let media = sample(size);
        let first = media.block(dir, 0).unwrap();
        for other in [
            Media::new(2, "-2", 3, "document:4", size),
            Media::new(1, "-3", 3, "document:4", size),
            Media::new(1, "-2", 4, "document:4", size),
            Media::new(1, "-2", 3, "document:5", size),
            Some(sample(size + 1)),
        ] {
            assert_ne!(other.unwrap().block(dir, 0).unwrap().id, first.id);
        }
        assert!(Media::new(1, "-2", 3, "photo:4", size).is_none());
        assert!(media.block(dir, 1).is_none());
        assert!(media.block(dir, size).is_none());
        let tail = media.block(dir, SLOTS * PART).unwrap();
        assert_ne!(first.path, tail.path);
        assert_eq!(
            media.legacy(dir, 0).unwrap().path,
            media.legacy(dir, SLOTS * PART).unwrap().path
        );
        assert_ne!(first.id, tail.id);
        let mut record = [&tail.digest(&[1; 9])[..], &[1; 9]].concat();
        assert_eq!(tail.verify(&record).unwrap(), [1; 9]);
        record[32] ^= 1;
        assert!(tail.verify(&record).is_none());
        assert!(tail.verify(&record[..40]).is_none());
    }

    #[tokio::test]
    async fn only_fetch_holes_and_propagate_errors() {
        let n = PART as usize;
        let hits = vec![(0, vec![1; n]), (2 * PART, vec![3; 7])];
        let data = assemble(hits, 0, 2 * n + 7, |at, len| async move {
            assert_eq!((at, len), (PART, n));
            Ok(vec![2; len])
        })
        .await
        .unwrap();
        assert_eq!(data, [vec![1; n], vec![2; n], vec![3; 7]].concat());
        assert_eq!(
            assemble(vec![], 0, 2 * n, |_, len| async move {
                assert_eq!(len, 2 * n);
                Err("offline")
            })
            .await,
            Err("offline")
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn sealed_roundtrip_and_corrupt_fallback() {
        let dir = std::env::temp_dir().join(format!("preview-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let media = sample(PART + 3);
        media.store(&dir, PART, &[1, 2, 3]).await;
        let hits = media.lookup(&dir, PART, 3).await;
        assert_eq!(
            assemble(hits, PART, 3, |_, _| async { Err("offline") })
                .await
                .unwrap(),
            [1, 2, 3]
        );
        let file = media.block(&dir, PART).unwrap().path;
        let mut bytes = fs::read(&file).unwrap();
        for reason in ["disk_space_low", "disk_space_unknown"] {
            let block = media.block(&dir, PART).unwrap();
            let mut checked = false;
            assert!(
                block
                    .write_with(&[4, 5, 6], |_, size| {
                        checked = true;
                        assert_eq!(size, bytes.len() as u64);
                        Err::<(), _>(reason)
                    })
                    .is_none()
            );
            assert!(checked);
            assert_eq!(fs::read(&file).unwrap(), bytes);
            assert_eq!(block.read().unwrap(), [1, 2, 3]);
            assert!(!file.with_extension("pending").exists());
        }
        *bytes.last_mut().unwrap() ^= 1;
        fs::write(&file, bytes).unwrap();
        let hits = media.lookup(&dir, PART, 3).await;
        assert_eq!(
            assemble(hits, PART, 3, |_, _| async { Ok(vec![9; 3]) })
                .await
                .unwrap(),
            [9; 3]
        );
        // Legacy slots remain readable, but new records never wrap at 64 MiB.
        let large = sample(SLOTS * PART + 3);
        let head = vec![42; PART as usize];
        large.store(&dir, 0, &head).await;
        large.store(&dir, SLOTS * PART, &[4, 5, 6]).await;
        assert_eq!(large.lookup(&dir, 0, head.len()).await[0].1, head);
        assert_eq!(large.lookup(&dir, SLOTS * PART, 3).await[0].1, [4, 5, 6]);
        let legacy = large.legacy(&dir, 0).unwrap();
        fs::rename(large.block(&dir, 0).unwrap().path, legacy.path).unwrap();
        assert_eq!(large.lookup(&dir, 0, head.len()).await[0].1, head);
        fs::remove_dir_all(dir).unwrap();
    }
}
