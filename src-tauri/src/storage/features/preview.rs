use super::*;
use crate::storage::dedup::Cover;

// The local player and catalog covers use different keys. Only read an existing
// verified, bounded cache entry; never request a decode from a video or the network.
fn scope_key(s: &Scope) -> String {
    let scope = json!([s.account.to_string(), s.root]).to_string();
    let mut a = 0x811c9dc5u32;
    let mut b = 0x9e3779b9u32;
    for x in format!("tgd-collection-v1:{scope}").encode_utf16() {
        a = (a ^ x as u32).wrapping_mul(0x01000193);
        b = (b ^ x as u32).wrapping_mul(0x85ebca6b).rotate_left(13)
    }
    format!("{a:08x}{b:08x}")
}
fn cached(db: &Store, s: &Scope, v: &Source) -> Option<Cover> {
    let local = crate::media::duplicates::cover(
        s.account,
        &s.root,
        v.id,
        &v.path,
        v.bytes as u64,
        &v.digest,
    )?;
    let peer = v.peer.to_string();
    let key = scope_key(s);
    let remote = |version: &str| {
        json!([
            key, peer, v.message, 0, version, v.media, v.bytes, null, "video"
        ])
        .to_string()
    };
    let main = remote(&v.media);
    let version = v.version.as_deref().map(remote);
    let scope = s.clone();
    let (dir,name,digest,size):(String,String,String,i64)=db.call(move|c|{scope.check(c)?;
 Ok(c.query_row("SELECT path,filename,b.digest,b.bytes FROM preview_ref r JOIN preview_blob b USING(account,digest) JOIN preview_root USING(account)
 WHERE r.account=? AND r.category='cover' AND r.variant='jpeg' AND r.valid_start=0 AND b.bytes BETWEEN 1 AND 8388608
 AND ((r.peer='local' AND r.resource=?) OR (r.peer=? AND r.resource IN (?,?))) ORDER BY r.peer='local' DESC LIMIT 1",params![scope.account,local,peer,main,version],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?) }).ok()?;
    let stem = name.strip_suffix(".bin")?;
    if stem.len() != 32 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let p = Path::new(&dir).join(name);
    if p.canonicalize().ok()? != p
        || p.starts_with(&s.canonical)
        || !p.symlink_metadata().ok()?.is_file()
    {
        return None;
    }
    let mut data = Vec::new();
    File::open(p)
        .ok()?
        .take(size as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() != size as usize || hex(&Sha256::digest(&data)) != digest {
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
}
pub(super) fn details(db: &Store, s: &Scope, v: &Source, old: Option<&Detail>) -> Detail {
    let meta: Value = v
        .metadata
        .as_ref()
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or_default();
    let source = std::iter::once(&meta)
        .chain(meta["variants"].as_array().into_iter().flatten())
        .find(|r| r["media_id"] == v.media && r["size"].as_i64().is_none_or(|n| n == v.bytes));
    let dim = |key: &str| source?[key].as_i64().filter(|n| *n > 0);
    let mut d = Detail {
        duration: v.duration.or_else(|| {
            meta["duration"]
                .as_f64()
                .map(|n| (n * 1000.).round() as i64)
                .filter(|n| *n > 0)
        }),
        width: dim("width"),
        height: dim("height"),
        codec: source
            .and_then(|r| r["codec"].as_str())
            .filter(|c| !c.is_empty() && c.len() <= 64)
            .map(str::to_owned),
        ..Default::default()
    };
    if let Some(existing) = old.filter(|x| x.hash.is_some()) {
        d.hash = existing.hash;
        d.weak = existing.weak;
    } else if let Some(cover) = cached(db, s, v) {
        d.hash = Some(cover.dhash as i64);
        d.weak = Some(cover.weak);
    }
    d
}
