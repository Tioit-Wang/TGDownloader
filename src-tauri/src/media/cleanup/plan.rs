use super::*;
use rusqlite::TransactionBehavior;

struct Entity {
    ids: Vec<i64>,
    outside: usize,
    protected: Option<&'static str>,
    estimate: i64,
}
pub(super) struct Plan {
    pub scope: Scope,
    pub mode: String,
    keep: BTreeSet<i64>,
    remove: BTreeSet<i64>,
    members: BTreeMap<i64, Member>,
    entities: Vec<Entity>,
    refs: BTreeMap<String, BTreeSet<Edge>>,
}

pub(super) fn preview(c: &Connection, batch: &Batch, choices: &Value, mode: &str) -> Result<Plan> {
    if !matches!(mode, "records" | "files") {
        return Err(INVALID);
    }
    batch.scope.check(c)?;
    let mut keep = BTreeSet::new();
    let mut remove = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for choice in choices.as_array().ok_or(INVALID)? {
        let index = choice["group"].as_u64().ok_or(INVALID)? as usize;
        let group = batch.groups.get(index).ok_or(INVALID)?;
        let id = choice["keep"].as_i64().ok_or(INVALID)?;
        let marked = choice["remove"].as_array().ok_or(INVALID)?;
        if !seen.insert(index) || !group.contains(&id) || marked.is_empty() {
            return Err(INVALID);
        }
        keep.insert(id);
        for value in marked {
            let id = value.as_i64().ok_or(INVALID)?;
            if !group.contains(&id) {
                return Err(INVALID);
            }
            remove.insert(id);
        }
    }
    if remove.is_empty() || !keep.is_disjoint(&remove) {
        return Err(INVALID);
    }
    let all = References::read(c).map_err(|_| STALE)?;
    let mut members = BTreeMap::new();
    let mut refs = BTreeMap::new();
    let mut grouped = BTreeMap::<String, Vec<i64>>::new();
    for &id in keep.iter().chain(&remove) {
        let m = batch.members.get(&id).ok_or(INVALID)?;
        m.check(c, &batch.scope)?;
        if !refs.contains_key(&m.path) {
            if files::inspect(&batch.scope, m, true)?.1 != m.stamp {
                return Err(STALE);
            }
            refs.insert(m.path.clone(), all.at(&m.path));
        }
        if !refs[&m.path].contains(&m.edge) {
            return Err(STALE);
        }
        members.insert(id, m.clone());
        if remove.contains(&id) {
            grouped.entry(m.path.clone()).or_default().push(id);
        }
    }
    let mut entities = Vec::new();
    for (path, ids) in grouped {
        let m = &members[&ids[0]];
        let selected: BTreeSet<_> = ids.iter().map(|id| members[id].edge.clone()).collect();
        if selected.len() != ids.len() {
            return Err(STALE);
        }
        let outside = refs[&path].difference(&selected).count();
        let protected = if outside > 0 {
            Some("仍有其他引用，仅解除已选记录")
        } else if !m.copy() && m.owner.as_deref() != Some(&m.relative) {
            Some("无法证明原始归属，仅解除记录")
        } else {
            None
        };
        let estimate = if mode == "files" && protected.is_none() {
            m.bytes
        } else {
            0
        };
        entities.push(Entity {
            ids,
            outside,
            protected,
            estimate,
        });
    }
    Ok(Plan {
        scope: batch.scope.clone(),
        mode: mode.into(),
        keep,
        remove,
        members,
        entities,
        refs,
    })
}

impl Plan {
    pub(super) fn summary(&self) -> Value {
        let entities=self.entities.iter().map(|e|json!({"ids":e.ids,"outsideRefs":e.outside,"protectedReason":e.protected,"bytes":self.members[&e.ids[0]].bytes,"estimatedBytes":e.estimate})).collect::<Vec<_>>();
        json!({"mode":self.mode,"keepIds":self.keep,"removeIds":self.remove,"entities":entities,"estimatedBytes":self.entities.iter().map(|e|e.estimate).sum::<i64>()})
    }
    fn recheck(&self, c: &Connection) -> Result<Vec<std::fs::File>> {
        self.scope.check(c)?;
        let current = References::read(c).map_err(|_| STALE)?;
        for (path, expected) in &self.refs {
            if current.at(path) != *expected {
                return Err(STALE);
            }
        }
        let mut verified = BTreeSet::new();
        let mut retained = vec![];
        // Verify the whole selection before the first mutation; pin retained
        // handles on Windows so replacement cannot destroy the only survivor.
        for id in self.keep.iter().chain(&self.remove) {
            let m = &self.members[id];
            m.check(c, &self.scope)?;
            if !verified.insert(&m.path) {
                continue;
            }
            let (file, id_now) = files::inspect(&self.scope, m, false).map_err(|_| STALE)?;
            if id_now != m.stamp {
                return Err(STALE);
            }
            if self.keep.contains(id) {
                retained.push(file)
            }
        }
        Ok(retained)
    }
    fn stage(&self, c: &Connection, e: &Entity) -> Result<()> {
        let s = &self.scope;
        for id in &e.ids {
            let m = &self.members[id];
            let changed=match m.edge {
                Edge::Receipt(receipt)=>{
                    let n=c.execute("DELETE FROM tasks WHERE rowid=? AND account=? AND root=? AND state='completed' AND receipt_path=?",params![m.id,s.user,s.root,m.path]).map_err(|_|STALE)?;
                    if n!=1{return Err(STALE)}
                    c.execute("DELETE FROM receipts WHERE rowid=? AND account=? AND path=? AND digest=?",params![receipt,s.user,m.path,m.digest])
                }
                Edge::Copy(id)=>c.execute("DELETE FROM media_copies WHERE copy_id=? AND account=? AND root=? AND path=? AND digest=?",params![id,s.user,s.root,m.path,m.digest]),
                Edge::Orphan(_)=>return Err(STALE),
            }.map_err(|_|STALE)?;
            if changed != 1 {
                return Err(STALE);
            }
        }
        if e.outside == 0 {
            let m = &self.members[&e.ids[0]];
            if !References::read(c)
                .map_err(|_| STALE)?
                .at(&m.path)
                .is_empty()
            {
                return Err(STALE);
            }
            c.execute(
                "DELETE FROM file_owners WHERE account=? AND path=? AND digest=?",
                params![s.user, m.path, m.digest],
            )
            .map_err(|_| STALE)?;
        }
        Ok(())
    }
    pub(super) fn execute(
        &self,
        c: &mut Connection,
        mut erase: impl FnMut(&Scope, &Member) -> Result<()>,
    ) -> Result<Value> {
        let mut tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| STALE)?;
        let _pins = self.recheck(&tx)?;
        let mut items = vec![];
        let mut released = 0;
        for e in &self.entities {
            let mut save = tx.savepoint().map_err(|_| STALE)?;
            let m = &self.members[&e.ids[0]];
            let attempt = (|| {
                self.scope.check(&save)?;
                if files::inspect(&self.scope, m, false)?.1 != m.stamp {
                    return Err(STALE);
                }
                self.stage(&save, e)?;
                if e.estimate > 0 {
                    erase(&self.scope, m)?;
                }
                Ok(())
            })();
            let (status, reason, bytes) = match attempt {
                Ok(()) => {
                    save.commit().map_err(|_| STALE)?;
                    if e.protected.is_some() && self.mode == "files" {
                        ("protected", e.protected, 0)
                    } else {
                        ("removed", None, e.estimate)
                    }
                }
                Err(reason) => {
                    save.rollback().map_err(|_| STALE)?;
                    ("failed", Some(reason), 0)
                }
            };
            released += bytes;
            for (index, id) in e.ids.iter().enumerate() {
                items.push(json!({"id":id,"status":status,"reason":reason,"releasedBytes":if index==0{bytes}else{0}}));
            }
        }
        tx.commit()
            .map_err(|_| "记录提交失败，请立即核对本地文件与下载记录")?;
        Ok(json!({"mode":self.mode,"items":items,"releasedBytes":released}))
    }
}
