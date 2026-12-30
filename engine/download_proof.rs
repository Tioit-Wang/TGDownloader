//! Private IPC challenge. A v2 checksum predates rename and cannot confer ownership.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(in crate::ipc) enum Request {
    Legacy(Item),
    Bound {
        item: Item,
        delivery_token: String,
        proof_only: bool,
    },
}

impl Request {
    pub(super) fn unpack(self) -> Result<(Item, Option<String>, bool)> {
        match self {
            Self::Legacy(item) => Ok((item, None, false)),
            Self::Bound {
                item,
                delivery_token,
                proof_only,
            } => {
                if delivery_token.len() != 64
                    || !delivery_token
                        .bytes()
                        .all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
                {
                    return Err("invalid_job");
                }
                Ok((item, Some(delivery_token), proof_only))
            }
        }
    }
}

// This value is written with queue's exclusive, synced publication only AFTER
// successful data publication. Never store the challenge itself on the volume.
fn marker(
    path: &Path,
    key: &str,
    token: &str,
    identity: [u8; 32],
    digest: &str,
) -> (PathBuf, [u8; 32]) {
    let mut h = Sha256::new();
    h.update(b"tgd-download-proof-v1\0");
    h.update(key.as_bytes());
    h.update(token.as_bytes());
    let name = format!(".tdl-{:x}.published", h.clone().finalize());
    h.update(identity);
    h.update(digest.as_bytes());
    (path.with_file_name(name), h.finalize().into())
}

pub(super) fn record(
    path: &Path,
    key: &str,
    token: &str,
    identity: [u8; 32],
    digest: &str,
) -> Result<()> {
    let (path, value) = marker(path, key, token, identity, digest);
    queue::Check::Record(path).verify(value)
}

pub(super) fn lookup(
    out: &Output,
    key: &str,
    size: u64,
    token: &str,
    stop: watch::Receiver<bool>,
) -> Result<Value> {
    let path = &out.path;
    let Some(file) = paths::regular(path)? else {
        return Ok(Value::Null);
    };
    let Some(identity) = transfer::file_identity(&file) else {
        return Ok(Value::Null);
    };
    let check = check(path, key)?;
    let queue::Check::Expected(digest) = &check else {
        return Ok(Value::Null);
    };
    let (marker, proof) = marker(path, key, token, identity, digest);
    let Some(mut held) = paths::regular(&marker)? else {
        return Ok(Value::Null);
    };
    let mut bytes = [0; 64];
    if held.metadata().map_err(|_| "read_result")?.len() != 64 {
        return Ok(Value::Null);
    }
    held.read_exact(&mut bytes).map_err(|_| "read_result")?;
    if bytes != queue::hex_digest(proof).as_bytes() {
        return Ok(Value::Null);
    }
    // Reuse complete's part exclusion and full, cancellable content check.
    if complete(path, key, &check, size, stop)?.is_none()
        || transfer::file_identity(&file) != Some(identity)
        || paths::regular(path)?
            .as_ref()
            .and_then(transfer::file_identity)
            != Some(identity)
    {
        return Ok(Value::Null);
    }
    Ok(json!({"published_v1":token,"bytes":size,"sha256":digest,"reused_bytes":0}))
}

// All attempts share this request-local meter, including the attempt dropped
// by select!. No bytes are inferred from progress or a checkpoint's length.
#[derive(Default)]
pub(super) struct Attempt {
    pub(super) token: Option<String>,
    pub(super) dispatched: Arc<AtomicU64>,
    pub(super) published: std::cell::Cell<bool>,
}

impl Attempt {
    pub(super) fn finish(&self, result: Result<Value>, size: u64) -> Result<Value> {
        if let (Some(token), Err(reason @ ("disk_space_low" | "disk_space_unknown" | "cancelled"))) =
            (&self.token, &result)
            && !self.published.get()
        {
            // The host reserved one logical file. Retries can exhaust that
            // reservation but never warrant a refund beyond it.
            let upper = self.dispatched.load(Ordering::Relaxed).min(size);
            return Ok(json!({"interrupted_v1":token,"reason":reason,"upper":upper}));
        }
        result
    }
}

#[test]
fn interruption_requires_bound_unpublished_attempt() {
    let mut a = Attempt::default();
    assert_eq!(a.finish(Err("disk_space_low"), 100), Err("disk_space_low"));
    a.token = Some("a".repeat(64));
    a.dispatched.store(40, Ordering::Relaxed);
    assert_eq!(a.finish(Err("cancelled"), 100).unwrap()["upper"], 40);
    a.dispatched.store(140, Ordering::Relaxed);
    assert_eq!(
        a.finish(Err("disk_space_unknown"), 100).unwrap()["upper"],
        100
    );
    assert_eq!(a.finish(Err("network"), 100), Err("network"));
    a.published.set(true);
    assert_eq!(a.finish(Err("cancelled"), 100), Err("cancelled"));
}
