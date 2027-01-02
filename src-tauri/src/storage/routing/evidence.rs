use super::*;
use crate::storage::dedup::Cover;

// Same scope and resource key as Cover.tsx and features/preview.rs. Only
// already persisted preview bytes are eligible; no decoding from a remote URL.
fn key(scope: &str, c: &Candidate, version: &str) -> String {
    let mut a = 0x811c9dc5u32;
    let mut b = 0x9e3779b9u32;
    for x in format!("tgd-collection-v1:{scope}").encode_utf16() {
        a = (a ^ x as u32).wrapping_mul(0x01000193);
        b = (b ^ x as u32).wrapping_mul(0x85ebca6b).rotate_left(13);
    }
    json!([
        format!("{a:08x}{b:08x}"),
        c.peer.to_string(),
        c.message,
        0,
        version,
        c.source,
        c.info["bytes"],
        null,
        "video"
    ])
    .to_string()
}
pub(super) fn cover_key(c: &Candidate) -> String {
    key(
        &json!([c.account.to_string(), c.workspace]).to_string(),
        c,
        &c.version,
    )
}
fn cover(db: &Connection, c: &Candidate) -> Result<Option<Cover>> {
    if c.info["kind"] != "video" {
        return Ok(None);
    }
    let alt = key(
        &json!([c.account.to_string(), c.workspace]).to_string(),
        c,
        &c.source,
    );
    let blob=db.query_row("SELECT path,filename,b.bytes,b.digest FROM preview_ref p JOIN preview_blob b USING(account,digest) JOIN preview_root USING(account)
        WHERE p.account=? AND p.peer=? AND p.category='cover' AND p.variant='jpeg' AND p.valid_start=0 AND b.bytes BETWEEN 1 AND 8388608
        AND p.resource IN (?,?) ORDER BY p.resource=? DESC LIMIT 1",params![c.account,c.peer.to_string(),cover_key(c),alt,cover_key(c)],
        |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)? as u64,r.get::<_,String>(3)?))).optional()?;
    Ok(blob.and_then(|(dir, name, size, digest)| {
        let stem = name.strip_suffix(".bin")?;
        if stem.len() != 32 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let path = Path::new(&dir).join(name);
        if path.canonicalize().ok()? != path
            || path.starts_with(&c.root)
            || !path.symlink_metadata().ok()?.is_file()
        {
            return None;
        }
        let mut data = Vec::new();
        File::open(path)
            .ok()?
            .take(size + 1)
            .read_to_end(&mut data)
            .ok()?;
        if data.len() as u64 != size || hex(&Sha256::digest(&data)) != digest {
            return None;
        }
        let mut reader = image::ImageReader::new(std::io::Cursor::new(data))
            .with_guessed_format()
            .ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(64 << 20);
        reader.limits(limits);
        Cover::from_cache(&reader.decode().ok()?.into_luma8(), false)
    }))
}

pub(super) struct Local {
    pub id: i64,
    peer: i64,
    message: i64,
    pub(super) media: String,
    path: String,
    relative: String,
    receipt: String,
    pub(super) bytes: i64,
    digest: String,
    attempt: i64,
    version: Option<String>,
    quality: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
    duration: Option<i64>,
    hash: Option<i64>,
    weak: bool,
}
impl Local {
    // Opaque binding, never a digest attributed to the new source. Rowid alone
    // is not stable after deletion or re-completion of a task.
    pub fn binding(&self) -> String {
        fingerprint(json!([
            self.id,
            self.peer,
            self.message,
            self.media,
            self.attempt,
            self.receipt,
            self.version,
            self.relative
        ]))
    }
    pub fn info(&self) -> Value {
        json!({"peer":self.peer.to_string(),"message":self.message,"name":self.relative.rsplit('/').next(),"bytes":self.bytes,"width":self.width,"height":self.height,"durationMs":self.duration})
    }
    pub fn verify(&self, c: &Candidate) -> Option<File> {
        crate::storage::sharing::verified_file(
            &c.root,
            &self.path,
            &self.relative,
            self.bytes,
            &self.digest,
        )
        .ok()
    }
    pub fn playback(&self) -> Option<(i64, crate::storage::catalog::FileKey)> {
        use crate::storage::catalog::{FileKey, Key};
        Some((
            self.peer,
            FileKey {
                key: Key {
                    message: self.message.try_into().ok()?,
                    item: 0,
                },
                source: self.media.clone(),
                version: self.version.clone()?,
            },
        ))
    }
}
// Receipt and stamp joins mirror T5a; unindexed receipts may only match by
// source or catalog version, never by caller-provided perceptual metadata.
const LOCALS:&str="SELECT v.local_id,v.peer,v.message,v.media,v.path,coalesce(b.relative,v.relative),v.receipt_copy,v.bytes,v.digest,v.attempt,
 m.version,q.quality,x.width,x.height,x.duration_ms,x.dhash,coalesce(x.weak,1)
 FROM catalog_completed v
 LEFT JOIN sharing_bindings b USING(account,peer,message,media,path,digest)
 LEFT JOIN catalog_matched m ON m.local_id=v.local_id
 LEFT JOIN catalog_sources q ON q.resource=m.resource AND q.version=m.version AND q.source=m.source
 LEFT JOIN video_features f ON f.account=v.account AND f.root=v.task_root AND f.path=v.path AND f.bytes=v.bytes AND f.digest=v.digest AND f.algorithm=1
 LEFT JOIN video_sources x ON x.account=v.account AND x.root=v.task_root AND x.local_id=v.local_id AND x.path=v.path
 AND x.media=v.media AND x.receipt=v.receipt_copy AND x.stamp=f.stamp AND x.version IS m.version AND x.quality IS nullif(q.quality,'')
 WHERE v.account=?1 AND v.root=?2 AND v.bytes>0 AND (?3 IS NULL OR v.local_id=?3)
 AND (v.media=?4 OR m.version=?5 OR (?6 AND x.dhash IS NOT NULL) OR ?3 IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM tracked_groups t WHERE t.account=v.account AND t.peer=v.peer AND (t.permission<>'allowed' OR t.removed_at IS NOT NULL))
 AND NOT EXISTS(SELECT 1 FROM catalog_files cf WHERE cf.resource=m.resource AND cf.version=m.version AND cf.source=m.source AND cf.root=v.root AND cf.missing=1)
 ORDER BY v.local_id";
fn locals(db: &Connection, c: &Candidate, only: Option<i64>, visual: bool) -> Result<Vec<Local>> {
    Ok(db
        .prepare_cached(LOCALS)?
        .query_map(
            params![c.account, c.root, only, c.source, c.version, visual],
            |r| {
                Ok(Local {
                    id: r.get(0)?,
                    peer: r.get(1)?,
                    message: r.get(2)?,
                    media: r.get(3)?,
                    path: r.get(4)?,
                    relative: r.get(5)?,
                    receipt: r.get(6)?,
                    bytes: r.get(7)?,
                    digest: r.get(8)?,
                    attempt: r.get(9)?,
                    version: r.get(10)?,
                    quality: r.get(11)?,
                    width: r.get(12)?,
                    height: r.get(13)?,
                    duration: r.get(14)?,
                    hash: r.get(15)?,
                    weak: r.get(16)?,
                })
            },
        )?
        .collect::<rusqlite::Result<_>>()?)
}
pub(super) fn local(db: &Connection, c: &Candidate, id: i64) -> Result<Option<Local>> {
    Ok(locals(db, c, Some(id), false)?.into_iter().next())
}
pub(super) struct Hit {
    pub target: Option<Local>,
    pub relation: &'static str,
    pub reasons: Vec<String>,
    pub reusable: bool,
    pub promote: bool,
}
fn close(a: i64, b: i64) -> bool {
    a > 0 && b > 0 && a.abs_diff(b) <= (a.min(b) as u64 / 50).min(1000)
}
// Only a rendition actually offered by this message may become its source.
// A matching version on the local side alone does not establish that fact.
fn offered(db: &Connection, c: &Candidate, v: &Local, edge: i64) -> Result<bool> {
    let mut matching = c.variants.iter().filter(|s| s["media_id"] == v.media);
    let Some(s) = matching.next() else {
        return Ok(false);
    };
    if matching.next().is_some()
        || !v.media.starts_with("document:")
        || s["size"] != v.bytes
        || v.bytes > 8 << 30
        || !matches!(
            s["mime"].as_str(),
            None | Some("video/mp4" | "video/webm" | "video/x-matroska")
        )
        || s["width"]
            .as_i64()
            .unwrap_or(0)
            .min(s["height"].as_i64().unwrap_or(0))
            != edge
    {
        return Ok(false);
    }
    // Mirror routing_authorized and sharing::candidates before mutating the
    // candidate. Catalog-less discovery may use the verified page itself.
    Ok(db.prepare_cached("SELECT 1 FROM routing_authorized a JOIN catalog_groups g USING(account,peer)
        LEFT JOIN catalog_items i ON i.scope=g.id AND i.message=a.message AND i.item=a.item
        WHERE a.cid=?1 AND (i.id IS NULL OR (EXISTS(SELECT 1 FROM catalog_sources s
            WHERE s.resource=i.id AND s.version=a.version AND s.source=?2 AND s.quality=?3)
          AND NOT EXISTS(SELECT 1 FROM catalog_sources s WHERE s.resource=i.id AND s.source=?2 AND s.version<>a.version)))
        AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.account=a.account AND t.peer=a.peer AND t.message=a.message AND t.media=?2)
        AND NOT EXISTS(SELECT 1 FROM discovery_candidates d WHERE d.account=a.account AND d.peer=a.peer AND d.message=a.message
          AND d.grant_revision=a.grant_revision AND d.item=a.item AND d.version=a.version AND d.source=?2)
        AND EXISTS(SELECT 1 FROM catalog_completed l JOIN sharing_entities e USING(account,path,bytes,digest)
          WHERE l.local_id=?4 AND l.task_root=a.workspace)")?.exists(params![c.id,v.media,v.quality,v.id])?)
}
pub(super) fn best(db: &Connection, c: &Candidate) -> Result<Hit> {
    let preview = cover(db, c)?;
    let rows = locals(db, c, None, preview.is_some())?;
    let mut common = std::collections::HashMap::new();
    let disputed = crate::storage::dedup::disputed(db, c.account, &c.source)?;
    for v in &rows {
        if let Some(h) = v.hash {
            let (d, weak) = common.entry(h).or_insert((v.digest.clone(), false));
            *weak |= *d != v.digest;
        }
    }
    let w = c.info["width"].as_i64().unwrap_or(0);
    let h = c.info["height"].as_i64().unwrap_or(0);
    let duration = c.info["durationMs"].as_i64().unwrap_or(0);
    let mut result = Hit {
        target: None,
        relation: "none",
        reasons: vec![],
        reusable: false,
        promote: false,
    };
    let mut rank = 0;
    for v in rows {
        if v.peer == c.peer && v.message == c.message && v.version.as_ref() != Some(&c.version) {
            continue;
        }
        let (score, relation, reasons, reusable) = if v.media == c.source {
            if disputed || c.info["bytes"] != v.bytes {
                continue;
            }
            (
                5,
                "exact",
                vec!["媒体源与大小一致，本地正文已核验".into()],
                true,
            )
        } else if c.info["kind"] == "video" && v.version.as_ref() == Some(&c.version) {
            let higher = v
                .quality
                .as_deref()
                .and_then(|q| q.strip_suffix('p')?.parse::<i64>().ok())
                .filter(|&e| w.min(h) > 0 && e > w.min(h));
            let confirmed_higher = c.automatic
                && higher.is_some()
                && offered(db, c, &v, higher.unwrap_or_default())?
                && !disputed
                && !crate::storage::dedup::disputed(db, c.account, &v.media)?
                && v.duration
                    .is_none_or(|d| duration == 0 || close(d, duration));
            (
                if confirmed_higher { 4 } else { 3 },
                "other_quality",
                vec![
                    if confirmed_higher {
                        "自动改选同版本高档，按改选后的媒体源与大小复用"
                    } else {
                        "同一版本，不同画质，保留目标源"
                    }
                    .into(),
                ],
                false,
            )
        } else if let (Some(a), Some(b)) = (preview, v.hash) {
            let distance = (a.dhash ^ b as u64).count_ones();
            if distance > 5 {
                continue;
            }
            let mut why = vec![format!("封面感知距离 {distance}")];
            let strong = !a.weak && !v.weak && !common[&b].1;
            let same = w.min(h) > 0 && (Some(w), Some(h)) == (v.width, v.height);
            let near = v.duration.is_some_and(|d| close(duration, d));
            if same {
                why.push("分辨率相同".into())
            }
            if near {
                why.push("时长接近".into())
            }
            if !strong {
                why.push("弱封面或重复封面".into())
            }
            if strong && same && near {
                (2, "similar", why, false)
            } else {
                (1, "cover_only", why, false)
            }
        } else {
            continue;
        };
        if score > rank && v.verify(c).is_some() {
            rank = score;
            result = Hit {
                target: Some(v),
                relation,
                reasons,
                reusable,
                promote: score == 4,
            };
            if rank == 5 {
                break;
            }
        }
    }
    Ok(result)
}
