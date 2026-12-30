use super::*;
#[derive(Serialize, Debug)]
pub struct Row {
    pub peer: String,
    pub category: String,
    pub bytes: u64,
    pub shared: u64,
    pub count: u64,
}
#[derive(Serialize, Debug)]
pub struct Usage {
    pub directory: PathBuf,
    pub total: u64,
    pub common: u64,
    pub managed: u64,
    pub playback: u64,
    pub index_payload: u64,
    pub index_shared: u64,
    pub warning: bool,
    pub blocked: bool,
    pub rows: Vec<Row>,
}
#[derive(Serialize)]
struct Object {
    blob: Blob,
    refs: Vec<Key>,
}
impl Cache {
    fn objects(&self) -> Result<Vec<Object>> {
        self.query(|db,id|{
 let mut q=db.prepare("SELECT b.digest,b.filename,b.bytes,r.peer,r.resource,r.category,r.variant FROM preview_blob b LEFT JOIN preview_ref r USING(account,digest) WHERE b.account=? ORDER BY b.digest,r.peer,r.resource,r.category,r.variant")?;
 let mut rows=q.query([id])?;let mut list=Vec::<Object>::new();
 while let Some(r)=rows.next()?{let blob=Blob::row(r)?;if list.last().is_none_or(|last|last.blob.digest!=blob.digest){list.push(Object{blob,refs:vec![]})}
 if let Some(peer)=r.get(3)? {list.last_mut().unwrap().refs.push(Key{peer,resource:r.get(4)?,category:r.get(5)?,variant:r.get(6)?});}}
 Ok(list)})
    }
    // Only attributable SQLite text payload. Never apportion whole database
    // pages, numeric fields, WAL, or the original video length to an account.
    fn index_usage(&self) -> Result<(Vec<Row>, u64)> {
        self.query(|db,id|{
 let mut q=db.prepare("WITH payload(scope,n) AS (
 SELECT scope,octet_length(title)+octet_length(origin)+octet_length(kind)+octet_length(current_version)+octet_length(remote) FROM catalog_items
 UNION ALL SELECT i.scope,octet_length(v.version) FROM catalog_versions v JOIN catalog_items i ON i.id=v.resource
 UNION ALL SELECT i.scope,octet_length(d.version)+octet_length(d.metadata) FROM catalog_display d JOIN catalog_items i ON i.id=d.resource
 UNION ALL SELECT i.scope,octet_length(s.source)+octet_length(s.quality)+octet_length(s.version) FROM catalog_sources s JOIN catalog_items i ON i.id=s.resource
 UNION ALL SELECT i.scope,octet_length(f.version)+octet_length(f.root)+octet_length(f.relative)+octet_length(f.digest)+octet_length(f.source) FROM catalog_files f JOIN catalog_items i ON i.id=f.resource)
 SELECT g.peer,coalesce(sum(p.n),0),(SELECT count(*) FROM catalog_items WHERE scope=g.id) FROM catalog_groups g LEFT JOIN payload p ON p.scope=g.id WHERE g.account=? GROUP BY g.id")?;
            let mut out = q.query_map([id], |r| Ok(Row {
                peer:r.get::<_,i64>(0)?.to_string(), category:"index".into(),
                bytes:nonnegative(r,1)?, count:nonnegative(r,2)?, shared:0,
            }))?.collect::<rusqlite::Result<Vec<_>>>()?;
            // Count each source record and each physical feature record once.
            // A path referenced from multiple peers contributes to shared only.
            let mut q=db.prepare("WITH sources AS (
                SELECT coalesce(cast(t.peer AS TEXT),'unassigned') peer,s.root,s.path,
                    octet_length(s.root)+octet_length(s.path)+octet_length(s.media)+octet_length(s.receipt)+octet_length(s.stamp)
                    +coalesce(octet_length(s.codec),0)+coalesce(octet_length(s.version),0)+coalesce(octet_length(s.quality),0) n
                FROM video_sources s LEFT JOIN tasks t ON t.rowid=s.local_id AND t.account=s.account AND t.root=s.root AND t.media=s.media
                WHERE s.account=?1),
            refs AS (SELECT DISTINCT peer,root,path FROM sources),
            features AS (SELECT f.root,f.path,octet_length(f.root)+octet_length(f.path)+octet_length(f.stamp)+octet_length(f.digest) n,
                (SELECT count(*) FROM refs r WHERE r.root=f.root AND r.path=f.path) owners
                FROM video_features f WHERE f.account=?1),
            parts(peer,n,shared,records) AS (
                SELECT peer,n,0,1 FROM sources UNION ALL
                SELECT coalesce(r.peer,'unassigned'),iif(f.owners>1,0,f.n),iif(f.owners>1,f.n,0),1
                FROM features f LEFT JOIN refs r USING(root,path) UNION ALL
                SELECT NULL,n,0,0 FROM features WHERE owners>1)
            SELECT peer,sum(n),sum(shared),sum(records) FROM parts GROUP BY peer")?;
            let mut rows=q.query([id])?;
            let mut shared=0;
            while let Some(r)=rows.next()? {
                if let Some(peer)=r.get(0)? {
                    out.push(Row{peer,category:"dedup".into(),bytes:nonnegative(r,1)?,shared:nonnegative(r,2)?,count:nonnegative(r,3)?});
                } else {shared=nonnegative(r,1)?;}
            }
            Ok((out,shared))
        })
    }
    pub fn usage(&self) -> Result<Usage> {
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        let root = self.root()?;
        let (mut rows, index_shared) = self.index_usage()?;
        let index_payload = index_shared + rows.iter().map(|r| r.bytes).sum::<u64>();
        let slots = self.playback_usage()?;
        let playback = slots.iter().map(|r| r.bytes).sum::<u64>();
        rows.extend(slots);
        let mut common = 0;
        let mut by_group = BTreeMap::new();
        for obj in self.objects()? {
            let Ok(_) = obj.blob.path(&root.dir) else {
                continue;
            };
            let bytes = obj.blob.bytes;
            let mut counts = BTreeMap::new();
            for key in obj.refs {
                *counts.entry((key.peer, key.category)).or_insert(0) += 1;
            }
            let shared = counts.len() != 1;
            if shared {
                common += bytes;
            }
            for ((peer, category), count) in counts {
                let row = by_group
                    .entry((peer.clone(), category.clone()))
                    .or_insert(Row {
                        peer,
                        category,
                        count: 0,
                        bytes: 0,
                        shared: 0,
                    });
                row.count += count;
                if shared {
                    row.shared += bytes
                } else {
                    row.bytes += bytes
                }
            }
        }
        rows.extend(by_group.into_values());
        let managed = common
            + rows
                .iter()
                .filter(|r| KINDS.contains(&r.category.as_str()))
                .map(|r| r.bytes)
                .sum::<u64>();
        let total = managed + playback;
        let status = volume::status(&self.db, &root.dir, 0)?;
        Ok(Usage {
            directory: root.dir,
            total,
            common,
            managed,
            playback,
            index_payload,
            index_shared,
            rows,
            blocked: !status.allowed,
            warning: status.warning,
        })
    }
}
impl Cache {
    pub fn migrate(&self, parent: &Path) -> Result<()> {
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        let old = self.root()?;
        if parent.canonicalize().map_err(|_| IO)?.starts_with(&old.dir) {
            return Err(IO);
        }
        let objects = self.objects()?;
        let size = objects
            .iter()
            .try_fold(0u64, |sum, o| sum.checked_add(o.blob.bytes).ok_or(IO))?;
        let target = self.fresh(parent)?;
        let mut lease = self.lease(&target, size)?;
        // The random target is private until the revision-checked publish. Reads
        // continue against the old root, even while this worker is parked.
        drop(_lock);
        let download = self.download.to_str().ok_or(STALE)?;
        let work = crate::storage::sync_center::activity::Work::start(
            self.id,
            self.epoch,
            download,
            "复制缓存",
            None,
            Some(size),
        );
        let check = |n, stage| {
            work.checkpoint(n, stage, || {
                let root = download.to_owned();
                self.query(move |db, id| {
                    Ok(!db
                        .prepare("SELECT 1 FROM workspace_roots WHERE account=? AND root<>?")?
                        .exists((id, root))?)
                })
                .unwrap_or(false)
            })
            .then_some(())
            .ok_or(STALE)
        };
        for obj in &objects {
            check(0, "复制缓存")?;
            let source = obj.blob.path(&old.dir)?;
            self.stage(
                &target,
                &obj.blob,
                File::open(source).map_err(|_| IO)?,
                &mut lease,
                |n| check(n, "复制缓存"),
            )?;
        }
        self.isolated(&target)?;
        for obj in objects {
            obj.blob.verify_with(&target, || check(0, "校验缓存"))?;
        }
        check(0, "切换缓存目录")?;
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        self.isolated(&target)?;
        let selected = download.to_owned();
        let path = target.to_str().ok_or(IO)?.to_owned();
        self.update(&old, move |db, id| {
            if db
                .prepare("SELECT 1 FROM workspace_roots WHERE account=? AND root<>?")?
                .exists((id, selected))?
            {
                return Err(Error::StalePage);
            }
            db.execute("UPDATE preview_root SET path=? WHERE account=?", (path, id))?;
            Ok(())
        })?;
        prefix::invalidate(self, None);
        Ok(())
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Scope {
    pub peer: Option<String>,
    pub categories: Vec<String>,
}
#[derive(Serialize, Debug)]
pub struct Plan {
    pub token: String,
    pub count: usize,
    pub bytes: u64,
    pub busy: usize,
}
impl Cache {
    pub fn cleanup(&self, scope: Scope, token: Option<String>) -> Result<Plan> {
        if scope.categories.is_empty()
            || scope
                .categories
                .iter()
                .any(|c| !KINDS.contains(&c.as_str()))
        {
            return Err(INVALID);
        }
        let _lock = OPERATIONS.lock().map_err(|_| IO)?;
        let root = self.root()?;
        let objects = self.objects()?;
        let mut remove = vec![];
        let mut unlink = vec![];
        let mut busy = 0;
        let mut bytes = 0;
        for obj in &objects {
            let matched: Vec<_> = obj
                .refs
                .iter()
                .filter(|k| {
                    scope.peer.as_ref().is_none_or(|p| *p == k.peer)
                        && scope.categories.contains(&k.category)
                })
                .collect();
            if matched.is_empty() {
                continue;
            }
            if matched.len() == obj.refs.len() {
                let path = obj.blob.verify(&root.dir)?;
                if READERS.lock().map_err(|_| IO)?.contains_key(&path) {
                    busy += matched.len();
                    continue;
                }
                bytes += obj.blob.bytes;
                remove.push(obj.blob.clone());
            }
            unlink.extend(matched.into_iter().cloned());
        }
        let encoded = serde_json::to_vec(&(
            self.id, self.epoch, &root.dir, root.rev, &scope, &objects, &unlink, busy,
        ))
        .map_err(|_| IO)?;
        let plan = Plan {
            token: hex(&Sha256::digest(encoded)),
            count: unlink.len(),
            bytes,
            busy,
        };
        let Some(token) = token else { return Ok(plan) };
        if token != plan.token {
            return Err(STALE);
        }
        self.isolated(&root.dir)?;
        let delete = remove.clone();
        self.update(&root,move|db,id|{
 for k in unlink {if db.execute("DELETE FROM preview_ref WHERE account=? AND peer=? AND resource=? AND category=? AND variant=?",params![id,k.peer,k.resource,k.category,k.variant])?!=1{return Err(Error::StalePage)}}
 for blob in delete {if db.execute("DELETE FROM preview_blob WHERE account=? AND digest=? AND NOT EXISTS(SELECT 1 FROM preview_ref WHERE account=? AND digest=?)",params![id,blob.digest,id,blob.digest])?!=1{return Err(Error::StalePage)}}Ok(())})?;
        if scope.categories.iter().any(|kind| kind == "photo") {
            prefix::invalidate(self, scope.peer.as_deref());
        }
        // A crash here may leave an unindexed file. Never delete before commit.
        for blob in remove {
            let path = blob.verify(&root.dir)?;
            fs::remove_file(path).map_err(|_| "缓存引用已解除，部分文件未释放")?;
        }
        Ok(plan)
    }
}
