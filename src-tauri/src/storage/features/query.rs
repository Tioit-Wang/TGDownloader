use super::*;
#[path = "copies.rs"]
mod copies;
use crate::media::video::LocalPlayback;
fn entry(item: &Item, status: &str, evidence: Vec<String>) -> Value {
    let mut row = item.src.row();
    let d = item.detail.as_ref().filter(|_| status == "ready");
    if let Some(ms) = d.and_then(|x| x.duration) {
        row["durationMs"] = json!(ms)
    }
    json!({"row":row,"status":status,"quality":item.src.quality,"width":d.and_then(|x|x.width),"height":d.and_then(|x|x.height),"codec":d.and_then(|x|x.codec.as_ref()),"evidence":evidence})
}
fn classify(a: &Item, b: &Item) -> Option<(&'static str, Vec<String>)> {
    if a.src.digest == b.src.digest && a.src.bytes == b.src.bytes {
        return Some(("exact", vec!["正文 SHA-256 与字节数一致".into()]));
    }
    if a.src.version.is_some() && a.src.version == b.src.version && a.src.media != b.src.media {
        return Some(("otherQuality", vec!["同一媒体版本，不同视频源".into()]));
    }
    let (x, y) = (a.detail.as_ref()?, b.detail.as_ref()?);
    let mut evidence = vec!["正文摘要不同".into()];
    let close = matches!((x.duration,y.duration),(Some(l),Some(r)) if l.abs_diff(r)<=(l.min(r) as u64 /50).min(1000));
    let dimensions =
        x.width.is_some() && x.height.is_some() && (x.width, x.height) == (y.width, y.height);
    if close {
        evidence.push("时长接近".into())
    }
    if dimensions {
        evidence.push("分辨率相同".into())
    }
    let distance = x
        .hash
        .zip(y.hash)
        .map(|(l, r)| (l ^ r).count_ones())
        .filter(|n| *n <= 5);
    if let Some(n) = distance {
        evidence.push(format!("封面感知距离 {n}"));
    } else if !(close && dimensions) {
        return None;
    }
    if distance.is_none() || !close || !dimensions || x.weak != Some(false) || y.weak != Some(false)
    {
        evidence.push("证据不足，封面或参数不能证明正文一致".into())
    }
    Some(("similar", evidence))
}
impl Store {
    #[cfg(test)]
    pub(crate) fn local_duplicates(&self, account: i64, root: &str, row: &Value) -> Result<Value> {
        self.duplicate_page(account, root, row, &LocalPlayback::default())
    }
    pub(crate) fn duplicate_page(
        &self,
        account: i64,
        root: &str,
        row: &Value,
        playback: &LocalPlayback,
    ) -> Result<Value> {
        let s = Scope::new(self, account, root)?;
        let id = row["id"].as_i64().ok_or(STALE)?;
        if !(1..(1 << 51)).contains(&id) || row["copy"] == true {
            return Err(STALE);
        }
        let mut target = rows(self, &s, 0, Some(id), 1)?.pop().ok_or(STALE)?;
        let original = target.src.row();
        if ["id", "peer", "message", "media_id", "bytes", "finished"]
            .iter()
            .any(|k| row[*k] != original[*k])
        {
            return Err(STALE);
        }
        let status = verify(self, &s, &mut target, true, &|| false)?;
        let evidence = match status {
            "ready" => "本地文件与回执 SHA-256 一致",
            "changed" => "正文与回执不符，请重新校验",
            _ => "文件缺失或不可访问",
        };
        let mut answer = json!({"target":entry(&target,status,vec![evidence.into()]),"exact":[],"otherQuality":[],"similar":[],"missing":0,"pending":0});
        answer["unavailable"] = json!([]);
        if status != "ready" {
            return Ok(answer);
        }
        let (mut cursor, mut missing, mut pending) = (0, 0, 0);
        let mut confirmed = vec![target.clone()];
        // A page can contain multiple receipts for a path whose stamp was just
        // refreshed. Resolve subsequent aliases against the committed entity.
        let mut refreshed = std::collections::HashSet::new();
        loop {
            let page = rows(self, &s, cursor, None, 128)?;
            if page.is_empty() {
                break;
            }
            for mut item in page {
                cursor = item.src.id;
                if cursor == id {
                    continue;
                }
                if refreshed.contains(&item.src.path) {
                    let current = rows(self, &s, 0, Some(cursor), 1)?.pop().ok_or(STALE)?;
                    if current.src != item.src {
                        return Err(STALE);
                    }
                    item = current;
                }
                let stamp = item.stamp.clone();
                let state = verify(self, &s, &mut item, false, &|| false)?;
                if stamp != item.stamp {
                    refreshed.insert(item.src.path.clone());
                }
                match state {
                    "pending" => pending += 1,
                    "ready" => {
                        if let Some((group, evidence)) = classify(&target, &item) {
                            answer[group]
                                .as_array_mut()
                                .unwrap()
                                .push(entry(&item, state, evidence));
                            confirmed.push(item);
                        }
                    }
                    _ => missing += 1,
                }
            }
        }
        copies::append(self, &s, &target, playback, &mut answer, &mut missing)?;
        // Exclude stale rows even if a later candidate took a long time to rehash.
        for item in &confirmed {
            if open(&s, &item.src).map(|(_, stamp)| stamp) != item.stamp {
                return Err(STALE);
            }
        }
        self.call(move |c| {
            let tx = c.transaction()?;
            for expected in confirmed {
                if load(&tx, &s, 0, Some(expected.src.id), 1)?.first() != Some(&expected) {
                    return Err(Error::StalePage);
                }
            }
            Ok(())
        })
        .map_err(|_| STALE)?;
        answer["pending"] = json!(pending);
        answer["missing"] = json!(missing);
        Ok(answer)
    }
}
#[cfg(test)]
impl Store {
    pub(crate) fn query_bytes_for_test(&self) -> usize {
        READ.replace(0)
    }
}
