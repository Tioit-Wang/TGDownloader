use super::*;

fn pixels(m: &Member) -> i64 {
    m.entry["width"]
        .as_i64()
        .unwrap_or(0)
        .saturating_mul(m.entry["height"].as_i64().unwrap_or(0))
}
fn similar(a: &Member, b: &Member) -> Option<String> {
    let close = matches!((a.entry["row"]["durationMs"].as_i64(),b.entry["row"]["durationMs"].as_i64()),(Some(x),Some(y)) if x>0 && y>0 && x.abs_diff(y)<=(x.min(y) as u64/50).min(1000));
    let dims = pixels(a) > 0
        && a.entry["width"] == b.entry["width"]
        && a.entry["height"] == b.entry["height"];
    let mut evidence = vec![];
    if close {
        evidence.push("时长接近".into())
    }
    if dims {
        evidence.push("分辨率相同".into())
    }
    if let Some(distance) = a
        .hash
        .zip(b.hash)
        .map(|(x, y)| (x ^ y).count_ones())
        .filter(|n| *n <= 5)
    {
        evidence.push(format!("封面感知距离 {distance}"));
        if a.weak != Some(false) || b.weak != Some(false) {
            evidence.push("封面信息量不足".into())
        }
    } else if !(close && dims) {
        return None;
    }
    Some(format!(
        "正文摘要不同；{}。不能证明内容相同，请播放核对。",
        evidence.join("；")
    ))
}

pub(super) fn build(
    s: &Scope,
    rows: Vec<Member>,
    single: Option<i64>,
    playback: &LocalPlayback,
    answer: &mut Value,
) -> Result<Batch> {
    let mut batch = Batch {
        scope: s.clone(),
        members: BTreeMap::new(),
        groups: vec![],
    };
    let mut ids = BTreeMap::new();
    let mut add = |kind: &str, indices: &[usize], evidence: &str| -> Result<()> {
        if indices.len() < 2
            || single
                .is_some_and(|id| !indices.iter().any(|&i| !rows[i].copy() && rows[i].id == id))
        {
            return Ok(());
        }
        let mut members = vec![];
        for &i in indices {
            let m = &rows[i];
            let id = if let Some(id) = ids.get(&i) {
                *id
            } else {
                let id = m.handle(s, playback)?;
                let mut entry = m.entry.clone();
                entry["row"]["id"] = json!(id);
                answer["entries"][id.to_string()] = entry;
                batch.members.insert(id, m.clone());
                ids.insert(i, id);
                id
            };
            members.push(id);
        }
        let best = *indices
            .iter()
            .max_by_key(|&&i| {
                let m = &rows[i];
                (
                    pixels(m),
                    m.entry["row"]["favorite"] == true,
                    !m.copy(),
                    std::cmp::Reverse(i),
                )
            })
            .ok_or(STALE)?;
        let reason = if kind == "exact" {
            "正文相同，优先保留已有收藏或原下载记录"
        } else if indices
            .iter()
            .any(|&i| pixels(&rows[i]) < pixels(&rows[best]))
        {
            "已知分辨率较高，建议播放检查画面与完整性"
        } else {
            "分辨率接近或未知，优先收藏或原记录，需人工核对"
        };
        answer["groups"].as_array_mut().ok_or(STALE)?.push(json!({"kind":kind,"members":members,"evidence":evidence,"recommended":ids[&best],"reason":reason}));
        batch.groups.push(members.into_iter().collect());
        Ok(())
    };
    let mut exact = BTreeMap::new();
    let mut distinct = BTreeMap::new();
    for (i, m) in rows.iter().enumerate() {
        exact
            .entry((&m.digest, m.bytes))
            .or_insert_with(Vec::new)
            .push(i);
        // Preserve each source in exact groups, but compare one physical file
        // per version/source in the other categories.
        if !m.copy() {
            distinct
                .entry((&m.path, &m.version, m.entry["row"]["media_id"].as_str()))
                .or_insert(i);
        }
    }
    for indices in exact.values() {
        add(
            "exact",
            indices,
            "正文 SHA-256 与字节数一致；共享文件只计一次",
        )?;
    }
    let mut comparisons: Vec<_> = distinct.values().copied().collect();
    if let Some(id) = single {
        let target = rows
            .iter()
            .position(|m| !m.copy() && m.id == id)
            .ok_or(STALE)?;
        comparisons.retain(|&i| rows[i].path != rows[target].path);
        comparisons.insert(0, target);
    }
    // Only compare plausible pairs. With <=5 differing bits at least one of
    // six disjoint hash bands is unchanged. Duration matches span at most one
    // neighbouring second. The final predicate still checks every candidate.
    let mut versions = BTreeMap::<&str, Vec<usize>>::new();
    let mut bands = BTreeMap::<(usize, u64), Vec<usize>>::new();
    let mut sizes = BTreeMap::<(i64, i64, i64), Vec<usize>>::new();
    for &j in &comparisons {
        let b = &rows[j];
        let mut candidates = BTreeSet::new();
        if let Some(v) = b.version.as_deref() {
            let group = versions.entry(v).or_default();
            candidates.extend(group.iter().copied());
            group.push(j);
        }
        if let Some(hash) = b.hash {
            for index in 0..6 {
                let band = bands
                    .entry((index, ((hash as u64) >> (index * 11)) & 2047))
                    .or_default();
                candidates.extend(band.iter().copied());
                band.push(j);
            }
        }
        if let (Some(w), Some(h), Some(ms)) = (
            b.entry["width"].as_i64(),
            b.entry["height"].as_i64(),
            b.entry["row"]["durationMs"].as_i64(),
        ) {
            for second in ms / 1000 - 1..=ms / 1000 + 1 {
                if let Some(group) = sizes.get(&(w, h, second)) {
                    candidates.extend(group.iter().copied());
                }
            }
            sizes.entry((w, h, ms / 1000)).or_default().push(j);
        }
        for i in candidates {
            let a = &rows[i];
            if single.is_some_and(|id| a.id != id) {
                continue;
            }
            if a.digest == b.digest && a.bytes == b.bytes {
                continue;
            }
            if a.version.is_some()
                && a.version == b.version
                && a.entry["row"]["media_id"] != b.entry["row"]["media_id"]
            {
                add("otherQuality", &[i, j], "同一媒体版本，不同视频源")?;
            } else if let Some(proof) = similar(a, b) {
                add("similar", &[i, j], &proof)?;
            }
        }
    }
    Ok(batch)
}
