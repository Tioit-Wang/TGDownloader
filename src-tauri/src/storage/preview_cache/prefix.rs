//! Only the engine decides what to download. Keep raw ranges distinct from
//! validated renderings, including when the latter differ only by JPEG EOI.
use super::*;
use serde_json::{Value, json};
use std::sync::{
    OnceLock, Weak,
    atomic::{AtomicBool, Ordering},
};

const PART: usize = 128 * 1024;
const BAD: &str = "预览数据无效";
type Flight = OnceLock<Result<Rendering>>;

#[derive(Clone, Debug, PartialEq)]
pub struct Rendering {
    pub value: Value,
    // A previous rendering is displayable, never an exact hit for a new target.
    pub exact: bool,
    pub warning: Option<&'static str>,
}
#[derive(Default)]
struct Lane {
    serial: Mutex<()>,
    flights: Mutex<HashMap<(String, Option<String>, PathBuf), Weak<Flight>>>,
    cancelled: AtomicBool,
}
// One Store per profile. Visit separates waiters, not the raw writer lock.
type Source = (usize, i64, String, String);
static LANES: LazyLock<Mutex<HashMap<Source, Weak<Lane>>>> = LazyLock::new(Default::default);

// Called after successful commit, still under OPERATIONS. Never wait on a
// writer here: its network closure can itself call the cache manager.
pub(super) fn invalidate(cache: &Cache, peer: Option<&str>) {
    LANES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(db, id, p, _), weak| {
            let Some(lane) = weak.upgrade() else {
                return false;
            };
            if *db == Arc::as_ptr(&cache.db) as usize
                && *id == cache.id
                && peer.is_none_or(|v| v == p)
            {
                lane.cancelled.store(true, Ordering::Release);
                return false;
            }
            true
        });
}
fn shared<K: Eq + std::hash::Hash, T: Default>(
    map: &Mutex<HashMap<K, Weak<T>>>,
    key: K,
) -> Result<Arc<T>> {
    let mut map = map.lock().map_err(|_| IO)?;
    map.retain(|_, w| w.strong_count() != 0);
    let slot = map.entry(key).or_default();
    Ok(slot.upgrade().unwrap_or_else(|| {
        let arc = Arc::new(T::default());
        *slot = Arc::downgrade(&arc);
        arc
    }))
}

#[derive(Serialize, Deserialize)]
enum Variant {
    Raw {
        thumb: String,
        declared: u64,
        bytes: usize,
    },
    Render {
        target: String,
        tier: String,
        thumb: String,
        declared: u64,
        end: usize,
    },
}
#[derive(Default)]
struct Saved {
    raw: Vec<u8>,
    thumb: Option<String>,
    fallback: Option<Value>,
    hit: Option<Value>,
}
fn block(n: usize, size: u64) -> bool {
    (n == PART || n == PART * 2) && (n as u64) < size
}
fn load(cache: &Cache, key: &Key, target: &str, size: u64) -> Result<Saved> {
    let k = key.clone();
    let variants = cache.query(move |db, id| {
        let mut stmt = db.prepare("SELECT variant FROM preview_ref WHERE account=? AND peer=? AND resource=? AND category='photo' AND valid_start=0 ORDER BY rowid DESC")?;
        Ok(stmt.query_map(params![id,k.peer,k.resource], |r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;
    let mut saved = Saved::default();
    for variant in variants {
        let Ok(meta) = serde_json::from_str::<Variant>(&variant) else {
            continue;
        };
        let k = Key {
            variant,
            ..key.clone()
        };
        match meta {
            Variant::Raw {
                thumb,
                declared,
                bytes,
            } if declared == size && block(bytes, size) => {
                if let Some(r) = cache.read(k)?
                    && r.data.len() == bytes
                {
                    if saved.thumb.as_ref().is_some_and(|t| t != &thumb)
                        || !r.data.starts_with(&saved.raw) && !saved.raw.starts_with(&r.data)
                    {
                        return Err(BAD);
                    }
                    if bytes > saved.raw.len() {
                        saved.raw = r.data.clone();
                        saved.thumb = Some(thumb);
                    }
                }
            }
            Variant::Render {
                target: t,
                tier,
                thumb,
                declared,
                end,
            } if t == target || saved.fallback.is_none() => {
                if let Some(r) = cache.read(k)? {
                    let value = json!({"data":STANDARD.encode(&r.data),"tier":tier,"thumb":thumb,"declared":declared,"end":end});
                    if t == target {
                        saved.hit = Some(value);
                        break;
                    }
                    saved.fallback = Some(value);
                }
            }
            _ => {}
        }
    }
    Ok(saved)
}
fn decode(text: &Value, max: usize) -> Result<Vec<u8>> {
    STANDARD
        .decode(text.as_str().filter(|s| s.len() <= max).ok_or(BAD)?)
        .map_err(|_| BAD)
}
fn validate(
    reply: &mut Value,
    size: u64,
    saved: &Saved,
    target: String,
) -> Result<Vec<(Variant, Vec<u8>)>> {
    let prefix = reply.as_object_mut().ok_or(BAD)?.remove("prefix");
    let jpeg = decode(&reply["data"], 983040)?;
    let thumb = reply["thumb"]
        .as_str()
        .filter(|v| matches!(*v, "s" | "m" | "x" | "y" | "w"))
        .ok_or(BAD)?
        .to_owned();
    let declared = reply["declared"].as_u64().ok_or(BAD)?;
    let end = reply["end"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= declared)
        .ok_or(BAD)? as usize;
    let tier = reply["tier"].as_str().ok_or(BAD)?;
    if !jpeg.starts_with(&[255, 216, 255]) || !jpeg.ends_with(&[255, 217]) {
        return Err(BAD);
    }
    let (w, h) =
        image::ImageReader::with_format(std::io::Cursor::new(&jpeg), image::ImageFormat::Jpeg)
            .into_dimensions()
            .map_err(|_| BAD)?;
    if w > 8192 || h > 8192 || w * h > 16_777_216 {
        return Err(BAD);
    }
    image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg).map_err(|_| BAD)?;
    let mut entries = vec![];
    match tier {
        "progressive" => {
            let raw = decode(&prefix.ok_or(BAD)?, 349528)?;
            if declared != size
                || !block(raw.len(), size)
                || !raw.starts_with(&saved.raw)
                || saved.thumb.as_ref().is_some_and(|t| t != &thumb)
            {
                return Err(BAD);
            }
            // Mirror the engine's copy-only EOI rule. The original must match
            // the decoded scan byte for byte; never write the patched copy back.
            let mut copy = raw.get(..end).ok_or(BAD)?.to_vec();
            if !copy.ends_with(&[255, 217]) {
                if copy.last() == Some(&255) {
                    copy.pop();
                }
                copy.extend([255, 217]);
            }
            if copy != jpeg {
                return Err(BAD);
            }
            if raw.len() > saved.raw.len() {
                entries.push((
                    Variant::Raw {
                        thumb: thumb.clone(),
                        declared,
                        bytes: raw.len(),
                    },
                    raw,
                ));
            }
        }
        "full" | "independent" | "fallback" => {
            if prefix.is_some()
                || end != jpeg.len()
                || declared != end as u64
                || declared > size
                || (tier == "full") != (declared == size)
                || tier == "full"
                    && (!jpeg.starts_with(&saved.raw)
                        || saved.thumb.as_ref().is_some_and(|t| t != &thumb))
            {
                return Err(BAD);
            }
        }
        _ => return Err(BAD),
    }
    entries.push((
        Variant::Render {
            target,
            tier: tier.to_owned(),
            thumb,
            declared,
            end,
        },
        jpeg,
    ));
    Ok(entries)
}

#[allow(clippy::too_many_arguments)]
pub fn photo_preview(
    db: &Arc<Store>,
    base: PathBuf,
    account: i64,
    root: &str,
    peer: &str,
    mut request: Value,
    visit: Option<&str>,
    live: impl Fn() -> bool,
    fetch: impl FnOnce(Value) -> Result<Value>,
) -> Result<Rendering> {
    if !live() {
        return Err(STALE);
    }
    let cache = Cache::open(db.clone(), account, base, root.into())?;
    let size = request["size"].as_u64().filter(|s| *s > 0).ok_or(INVALID)?;
    if request["method"] != "media_cover"
        || request["peer"] != peer
        || request["message_id"].as_i64().is_none_or(|n| n <= 0)
        || !request["media_id"]
            .as_str()
            .is_some_and(|id| id.starts_with("photo:"))
        || peer == "local"
    {
        return Err(INVALID);
    }
    request["photo"]
        .as_object_mut()
        .ok_or(INVALID)?
        .remove("prefix");
    let target = hex(&Sha256::digest(request["photo"].to_string()));
    let identity = request
        .as_object_mut()
        .ok_or(INVALID)?
        .remove("catalogIdentity");
    let resource = json!([
        "progressive-v1",
        cache.epoch,
        identity,
        request["message_id"],
        request["media_id"],
        size
    ])
    .to_string();
    let key = Key {
        peer: peer.into(),
        resource,
        category: "photo".into(),
        variant: target.clone(),
    };
    key.validate()?;
    let lane = shared(
        &LANES,
        (
            Arc::as_ptr(db) as usize,
            account,
            peer.into(),
            key.resource.clone(),
        ),
    )?;
    let flight = shared(
        &lane.flights,
        (
            target.clone(),
            visit.map(str::to_owned),
            cache.download.clone(),
        ),
    )?;
    let current = || {
        if lane.cancelled.load(Ordering::Acquire) || !live() {
            return Err(STALE);
        }
        cache.query(|_, _| Ok(()))
    };
    let result = flight.get_or_init(|| {
        let _serial = lane.serial.lock().map_err(|_| IO)?;
        current()?;
        let saved = load(&cache, &key, &target, size)?;
        if let Some(value) = saved.hit {
            return Ok(Rendering {
                value,
                exact: true,
                warning: None,
            });
        }
        if !saved.raw.is_empty() {
            request["photo"]["prefix"] = STANDARD.encode(&saved.raw).into();
        }
        current()?;
        let fetched = fetch(request);
        current()?;
        let checked = fetched.and_then(|mut reply| {
            let entries = validate(&mut reply, size, &saved, target)?;
            Ok((reply, entries))
        });
        let (reply, entries) = match checked {
            Ok(ok) => ok,
            Err(err) => {
                return saved
                    .fallback
                    .map(|value| Rendering {
                        value,
                        exact: false,
                        warning: None,
                    })
                    .ok_or(err);
            }
        };
        let mut batch = Vec::with_capacity(entries.len());
        for (meta, data) in &entries {
            let variant = serde_json::to_string(meta).map_err(|_| BAD)?;
            batch.push((
                Key {
                    variant,
                    ..key.clone()
                },
                0,
                data.as_slice(),
            ));
        }
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        current()?;
        let warning = match cache.put_locked(&batch, &live) {
            Ok(()) => None,
            Err(reason @ (volume::LOW | volume::UNKNOWN | volume::LOST)) => Some(reason),
            Err(reason) => return Err(reason),
        };
        Ok(Rendering {
            value: reply,
            exact: true,
            warning,
        })
    });
    current()?;
    result.clone()
}
