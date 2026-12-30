//! Read one WAL snapshot with keyset pages, not the current UI page. Use the
//! same evidence as T5a, without invoking its full-library query per target.
use super::*;
mod groups;

#[derive(Clone, PartialEq)]
pub(super) struct Member {
    pub id: i64,
    pub edge: Edge,
    pub path: String,
    pub relative: String,
    pub digest: String,
    pub bytes: i64,
    pub stamp: String,
    pub owner: Option<String>,
    pub generation: i64,
    source: Value,
    indexed: Option<String>,
    actual: Option<String>,
    version: Option<String>,
    hash: Option<i64>,
    weak: Option<bool>,
    pub entry: Value,
}
impl Member {
    pub fn copy(&self) -> bool {
        matches!(self.edge, Edge::Copy(_))
    }
    pub fn check(&self, c: &Connection, s: &Scope) -> Result<()> {
        let mut current = page(c, s, self.copy(), self.id - 1, 1)?
            .pop()
            .ok_or(STALE)?;
        current.stamp = self.stamp.clone();
        if current != *self {
            return Err(STALE);
        }
        Ok(())
    }
    fn handle(&self, s: &Scope, playback: &LocalPlayback) -> Result<i64> {
        if !self.copy() {
            return Ok(self.id);
        }
        let (source, scope) = (self.clone(), s.clone());
        playback.copy_id(Some(Arc::new(move |db, user, root| {
            if scope.user != user || scope.root != root {
                return None;
            }
            let mut c = connection(db, false).ok()?;
            let tx = c.transaction().ok()?;
            scope.check(&tx).ok()?;
            source.check(&tx, &scope).ok()?;
            let (file, current) = files::inspect(&scope, &source, false).ok()?;
            (current == source.stamp)
                .then(|| (file, source.path.clone().into(), source.bytes as u64))
        })))
    }
}
pub(super) struct Batch {
    pub scope: Scope,
    pub members: BTreeMap<i64, Member>,
    pub groups: Vec<BTreeSet<i64>>,
}

fn page(c: &Connection, s: &Scope, copy: bool, after: i64, limit: i64) -> Result<Vec<Member>> {
    let sql = if copy {
        "SELECT m.copy_id,m.copy_id,m.path,m.relative,m.bytes,m.digest,e.generation,m.peer,m.message,m.media,m.finished,
          json_array(m.attempt,m.receipt_copy,m.source_generation,m.source_path,m.task_id),NULL,f.stamp,f.digest,
          NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
         FROM media_copies m JOIN sharing_entities e USING(account,path,bytes,digest)
         LEFT JOIN video_features f ON f.account=m.account AND f.root=m.root AND f.path=m.path AND f.bytes=m.bytes AND f.algorithm=1
         WHERE m.account=? AND m.root=? AND m.copy_id>? ORDER BY m.copy_id LIMIT ?"
    } else {
        "SELECT v.local_id,p.rowid,v.path,coalesce(b.relative,v.relative),v.bytes,v.digest,e.generation,v.peer,v.message,v.media,p.finished,
           json_array(v.attempt,v.receipt_copy,v.relative,t.favorite,o.peer,o.message,o.media),o.relative,f.stamp,f.digest,
           m.version,x.quality,coalesce(x.duration_ms,t.duration_ms),x.width,x.height,x.codec,x.dhash,x.weak
         FROM catalog_completed v JOIN tasks t ON t.rowid=v.local_id
         JOIN receipts p ON p.account=v.account AND p.peer=CAST(v.peer AS TEXT) AND p.message=v.message AND p.media=v.media AND p.path=v.path
         JOIN sharing_entities e ON e.account=v.account AND e.path=v.path AND e.digest=v.digest AND e.bytes=v.bytes
         LEFT JOIN file_owners o ON o.account=v.account AND o.path=v.path AND o.digest=v.digest
         LEFT JOIN sharing_bindings b ON b.account=v.account AND b.peer=v.peer AND b.message=v.message AND b.media=v.media AND b.path=v.path AND b.digest=v.digest
         LEFT JOIN catalog_matched m ON m.local_id=v.local_id
         LEFT JOIN catalog_sources q ON q.resource=m.resource AND q.version=m.version AND q.source=m.source
         LEFT JOIN video_features f ON f.account=v.account AND f.root=v.task_root AND f.path=v.path AND f.bytes=v.bytes AND f.algorithm=1
         LEFT JOIN video_sources x ON x.account=v.account AND x.root=v.task_root AND x.local_id=v.local_id AND x.media=v.media
           AND x.path=v.path AND x.receipt=v.receipt_copy AND x.stamp=f.stamp AND x.version IS m.version AND x.quality IS nullif(q.quality,'')
         WHERE v.account=? AND v.task_root=? AND v.local_id>? AND v.local_id<2251799813685248 ORDER BY v.local_id LIMIT ?"
    };
    let mut stmt = c.prepare_cached(sql).map_err(|_| STALE)?;
    let rows=stmt.query_map(params![s.user,s.root,after,limit],|r|{
        let id=r.get(0)?;
        let edge=if copy{Edge::Copy(id)}else{Edge::Receipt(r.get(1)?)};
        let relative:String=r.get(3)?;
        let bytes:i64=r.get(4)?;
        let name=relative.rsplit('/').next().unwrap_or_default();
        let format=name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
        let source:String=r.get(11)?;
        let source:Value=serde_json::from_str(&source).unwrap_or_default();
        let entry=json!({"row":{"id":id,"copy":copy,"name":name,"format":format,"bytes":bytes,"peer":r.get::<_,i64>(7)?.to_string(),
           "message":r.get::<_,i64>(8)?,"media_id":r.get::<_,String>(9)?,"finished":r.get::<_,i64>(10)?,"favorite":!copy && source[3]==1,
           "durationMs":r.get::<_,Option<i64>>(17)?},"width":r.get::<_,Option<i64>>(18)?,"height":r.get::<_,Option<i64>>(19)?,
           "codec":r.get::<_,Option<String>>(20)?,"quality":r.get::<_,Option<String>>(16)?,"status":"ready","evidence":[]});
        Ok(Member{id,edge,path:r.get(2)?,relative,bytes,digest:r.get(5)?,generation:r.get(6)?,source,owner:r.get(12)?,indexed:r.get(13)?,actual:r.get(14)?,version:r.get(15)?,hash:r.get(21)?,weak:r.get(22)?,entry,stamp:String::new()})
    }).map_err(|_|STALE)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| STALE)
}

pub(super) fn run(
    c: &mut Connection,
    s: &Scope,
    range: &Value,
    playback: &LocalPlayback,
) -> Result<(Batch, Value)> {
    let tx = c.transaction().map_err(|_| STALE)?;
    s.check(&tx)?;
    let mut peer = None;
    let mut directory = None;
    let mut single = None;
    match range["kind"].as_str() {
        Some("all") => (),
        Some("group") => peer = Some(range["peer"].as_str().ok_or(INVALID)?),
        Some("directory") => {
            directory = Some(
                range["directory"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .ok_or(INVALID)?,
            )
        }
        Some("single") => single = Some(range["row"]["id"].as_i64().ok_or(INVALID)?),
        _ => return Err(INVALID),
    }
    let work = crate::storage::sync_center::activity::Work::start(
        s.user,
        s.login,
        &s.root,
        "核对本地文件",
        peer.map(str::to_owned),
        None,
    );
    // The scan transaction pins its snapshot; cancellation needs a fresh reader.
    let live = || {
        tx.path()
            .is_some_and(|p| super::super::reader(Path::new(p)).is_ok_and(|c| s.check(&c).is_ok()))
    };
    let mut processed = 0;
    let mut dirs = BTreeSet::new();
    let mut peers = BTreeSet::new();
    let (mut missing, mut denied, mut pending, mut changed) = (0, 0, 0, 0);
    let mut rows = Vec::new();
    let mut entities = BTreeSet::new();
    for copy in [false, true] {
        let mut cursor = 0;
        loop {
            let items = page(&tx, s, copy, cursor, 128)?;
            if items.is_empty() {
                break;
            }
            for mut m in items {
                cursor = m.id;
                if !matches!(
                    m.entry["row"]["format"].as_str(),
                    Some("mp4" | "mkv" | "webm")
                ) {
                    continue;
                }
                let source = m.entry["row"]["peer"].as_str().ok_or(STALE)?;
                peers.insert(source.to_owned());
                let parent = m.relative.rsplit_once('/').map_or(".", |v| v.0);
                dirs.insert(parent.to_owned());
                for (i, _) in parent.match_indices('/') {
                    dirs.insert(parent[..i].to_string());
                }
                if peer.is_some_and(|p| source != p)
                    || directory.is_some_and(|d| {
                        parent != d
                            && !parent
                                .strip_prefix(d)
                                .is_some_and(|suffix| suffix.starts_with('/'))
                    })
                {
                    continue;
                }
                if !work.checkpoint(processed, "核对本地文件", live) {
                    return Err(STALE);
                }
                processed = 1;
                if !Path::new(&m.path).starts_with(&s.canonical) {
                    denied += 1;
                    continue;
                }
                let Ok((_, stamp)) = files::inspect(s, &m, copy && m.indexed.is_none()) else {
                    if matches!(Path::new(&m.path).try_exists(), Ok(false)) {
                        missing += 1
                    } else {
                        denied += 1
                    }
                    continue;
                };
                if !copy && m.indexed.is_none() {
                    pending += 1;
                    continue;
                }
                if m.indexed.is_some()
                    && (m.indexed.as_ref() != Some(&stamp) || m.actual.as_ref() != Some(&m.digest))
                {
                    changed += 1;
                    continue;
                }
                m.stamp = stamp;
                entities.insert(m.path.clone());
                rows.push(m);
            }
        }
    }
    if !work.checkpoint(processed, "整理重复组", live) {
        return Err(STALE);
    }
    if let Some(id) = single {
        let target = rows.iter().find(|m| !m.copy() && m.id == id).ok_or(STALE)?;
        if ["peer", "message", "media_id", "bytes", "finished"]
            .iter()
            .any(|key| range["row"][key] != target.entry["row"][key])
        {
            return Err(STALE);
        }
    }
    let mut answer = json!({"groups":[],"entries":{},"indexed":rows.len(),"entities":entities.len(),"pending":pending,"missing":missing,"denied":denied,"changed":changed,"directories":dirs,"peers":peers});
    let batch = groups::build(s, rows, single, playback, &mut answer)?;
    Ok((batch, answer))
}
