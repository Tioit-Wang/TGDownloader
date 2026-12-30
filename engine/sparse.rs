//! Best-effort shared preview blocks in the private account workdir. A slot
//! collision evicts an entry; neither its filename nor the clear index is trusted.
use super::video_part::PART;
use crate::{Result, dpapi};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tdl_rust::user::canonical;

// Fixed names bound storage even across crashes and concurrent workers.
const SLOTS: u64 = 512;
const MAX_RECORD: u64 = PART + 4096;
type Hits = Vec<(u64, Vec<u8>)>;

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
        // Consecutive parts use consecutive slots instead of evicting each other.
        let base = u64::from_le_bytes(self.key[..8].try_into().ok()?);
        let slot = base.wrapping_add(offset / PART) % SLOTS;
        Some(Block {
            path: dir.join(format!(".preview-v1-{slot:03x}")),
            id: Sha256::new()
                .chain_update(self.key)
                .chain_update(offset.to_le_bytes())
                .finalize()
                .into(),
            len: (self.size - offset).min(PART) as usize,
        })
    }

    pub async fn store(self, dir: &Path, offset: u64, data: &[u8]) {
        let Some(block) = self.block(dir, offset) else {
            return;
        };
        if block.len != data.len() {
            return;
        }
        let data = data.to_vec();
        let _ = tokio::task::spawn_blocking(move || block.write(&data)).await;
    }

    pub async fn lookup(self, dir: &Path, offset: u64, len: usize) -> Hits {
        let Some(end) = offset.checked_add(len as u64).filter(|n| *n <= self.size) else {
            return vec![];
        };
        let dir = dir.to_owned();
        tokio::task::spawn_blocking(move || {
            (offset..end)
                .step_by(PART as usize)
                .filter_map(|at| {
                    let block = self.block(&dir, at)?;
                    if block.len as u64 > end - at {
                        return None;
                    }
                    Some((at, block.read()?))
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
// Keep up to 4 head blocks per media and a rolling window of recent data.
type WindowBlock = ([u8; 32], u64, Vec<u8>);
#[derive(Default)]
pub(super) struct DownloadWindow {
    blocks: std::sync::Mutex<std::collections::VecDeque<WindowBlock>>,
}

impl DownloadWindow {
    pub fn publish(&self, media: Media, offset: u64, data: &[u8]) {
        if !offset.is_multiple_of(PART)
            || offset >= media.size
            || data.len() as u64 > media.size - offset
        {
            return;
        }
        let Ok(mut blocks) = self.blocks.lock() else { return };
        for (index, chunk) in data.chunks(PART as usize).enumerate() {
            let at = offset + index as u64 * PART;
            if chunk.len() as u64 != PART.min(media.size - at) {
                continue;
            }
            blocks.retain(|(key, pos, _)| *key != media.key || *pos != at);
            if blocks.len() >= 128 {
                let heads = blocks.iter().filter(|(_, pos, _)| *pos < 4 * PART).count();
                let evict = blocks.iter().position(|(_, pos, _)| {
                    (*pos < 4 * PART) == (at < 4 * PART && heads >= 32)
                });
                blocks.remove(evict.unwrap_or(0));
            }
            blocks.push_back((media.key, at, chunk.to_vec()));
        }
    }

    pub fn get(&self, media: Media, offset: u64) -> Option<Vec<u8>> {
        self.blocks.lock().ok()?.iter()
            .find(|(key, at, _)| *key == media.key && *at == offset)
            .map(|(_, _, bytes)| bytes.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_download_window_is_bounded_and_version_scoped() {
        let window = DownloadWindow::default();
        let media = sample(140 * PART + 3);
        window.publish(media, 0, &[1, 2]);
        assert!(window.get(media, 0).is_none());
        window.publish(media, 0, &vec![7; 140 * PART as usize + 3]);
        assert_eq!(window.blocks.lock().unwrap().len(), 128);
        assert_eq!(window.get(media, 0).unwrap().len(), PART as usize);
        assert!(window.get(media, 4 * PART).is_none());
        assert_eq!(window.get(media, 140 * PART).unwrap(), [7, 7, 7]);
        assert!(window.get(sample(140 * PART), 0).is_none());
        let other = Media::new(1, "-2", 3, "document:5", media.size).unwrap();
        assert!(window.get(other, 0).is_none());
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
        assert_eq!(first.path, tail.path);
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
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
