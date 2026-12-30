//! Local-only, advisory decisions. Never attach a receipt, change preferences or
//! enqueue work here. Recheck the selected binding before acting on a decision.
use super::{
    Error, Result, Store,
    catalog::{FileKey, Key, Ticket},
};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;
mod preview;
pub use preview::{Cover, Preview};

#[derive(Clone, Debug)]
pub struct Origin {
    pub ticket: Ticket,
    pub file: FileKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Automatic,
    Explicit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Relation {
    Exact,
    OtherQuality,
    Similar,
    CoverOnly,
    Inconclusive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Evidence {
    MediaId,
    Digest,
    Bytes,
    Version,
    HigherQuality,
    Duration,
    Dimensions,
    CoverDistance(u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Conflict {
    Replacement,
    Digest,
    Bytes,
    Unavailable,
    ExplicitSource,
    Duration,
    Dimensions,
    WeakCover,
}

#[derive(Debug)]
pub struct Decision {
    pub candidate: Origin,
    pub relation: Relation,
    pub evidence: Vec<Evidence>,
    pub conflicts: Vec<Conflict>,
    /// A verified candidate, not necessarily eligible to satisfy the request.
    pub local_id: Option<i64>,
    pub reusable: bool,
}

#[derive(Debug)]
pub struct Report {
    pub target: Origin,
    pub matches: Vec<Decision>,
}

/// Only backend evidence for this exact target source; never deserialize from IPC.
#[derive(Default, Clone)]
pub struct Features {
    pub bytes: Option<u64>,
    pub sha256: Option<[u8; 32]>,
    pub preview: Preview,
}

/// T5a passes shortlisted cached features. Bind to both account and receipt
/// digest: a queue row ID can be recycled after removal.
#[derive(Clone)]
pub struct Indexed {
    pub account: i64,
    pub local_id: i64,
    pub digest: String,
    pub preview: Preview,
}

#[derive(PartialEq)]
struct Candidate {
    peer: i64,
    revision: i64,
    message: i32,
    version: String,
    source: String,
    quality: String,
    id: i64,
    bytes: i64,
    digest: String,
    attempt: i64,
    receipt: String,
    root: String,
    path: String,
    relative: String,
    generation: i64,
}

#[derive(PartialEq)]
struct Snapshot {
    generation: i64,
    disputed: bool,
    variant_conflicts: std::collections::HashSet<String>,
    video: bool,
    quality: String,
    candidates: Vec<Candidate>,
}

/// Conflict recall must precede all candidate limits and directory filters.
/// A missing local file or lost catalog entry cannot resolve an ID collision.
pub(crate) fn disputed(db: &Connection, account: i64, source: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT count(DISTINCT digest)>1 FROM (
            SELECT digest FROM receipts WHERE account=?1 AND media=?2
            UNION ALL SELECT CASE WHEN json_valid(receipt_copy) THEN json_extract(receipt_copy,'$[1]') END
             FROM tasks WHERE account=?1 AND media=?2 AND state='completed')",
        params![account, source], |r| r.get(0),
    )?)
}

/// Downloads have already resolved an individual source. Neither a higher
/// rendition nor an unrelated same-length file may be bound as that source.
pub(crate) fn source_allowed(
    intent: Intent,
    same_source: bool,
    disputed: bool,
    known: bool,
) -> bool {
    (same_source || intent == Intent::Automatic && known) && (!disputed || known)
}

fn snapshot(db: &Connection, target: &Origin, digest: Option<&str>, ids: &str) -> Result<Snapshot> {
    let t = target.ticket;
    let k = &target.file;
    let (generation, video, quality, root): (i64, bool, String, String) = db
        .query_row(
            "SELECT (SELECT generation FROM login_generation),i.kind='video',s.quality,r.root
         FROM catalog_groups g JOIN catalog_roots r USING(account)
         JOIN catalog_items i ON i.scope=g.id JOIN catalog_sources s ON s.resource=i.id
         WHERE g.account=? AND g.account IN (SELECT id FROM active_accounts)
         AND g.peer=? AND r.epoch=? AND g.revision=? AND i.message=? AND i.item=?
         AND s.version=? AND s.source=?",
            params![
                t.account,
                t.peer,
                t.epoch,
                t.revision,
                k.key.message,
                k.key.item,
                k.version,
                k.source
            ],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .ok_or(Error::StalePage)?;
    let mut query = db.prepare(
        "SELECT c.peer,g.revision,c.message,c.version,c.source,s.quality,c.local_id,
                c.bytes,c.digest,c.attempt,c.receipt_copy,c.task_root,c.path,c.relative,e.generation
         FROM catalog_matched c JOIN catalog_files f USING(resource,version,source,root,relative,digest)
         JOIN sharing_entities e USING(account,path,bytes,digest)
         JOIN catalog_sources s USING(resource,version,source)
         JOIN catalog_groups g ON g.account=c.account AND g.peer=c.peer
         WHERE c.account=? AND c.root=? AND c.bytes>0 AND (c.source=? OR c.digest=? OR c.version=?
           OR (c.peer=? AND c.message=? AND ?=0) OR c.local_id IN (SELECT value FROM json_each(?)))
         ORDER BY c.local_id,c.version")?;
    let candidates = query
        .query_map(
            params![
                t.account,
                root,
                k.source,
                digest,
                k.version,
                t.peer,
                k.key.message,
                k.key.item,
                ids
            ],
            |r| {
                Ok(Candidate {
                    peer: r.get(0)?,
                    revision: r.get(1)?,
                    message: r.get(2)?,
                    version: r.get(3)?,
                    source: r.get(4)?,
                    quality: r.get(5)?,
                    id: r.get(6)?,
                    bytes: r.get(7)?,
                    digest: r.get(8)?,
                    attempt: r.get(9)?,
                    receipt: r.get(10)?,
                    root: r.get(11)?,
                    path: r.get(12)?,
                    relative: r.get(13)?,
                    generation: r.get(14)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut variant_conflicts = std::collections::HashSet::new();
    for c in &candidates {
        if video
            && c.version == k.version
            && c.source != k.source
            && disputed(db, t.account, &c.source)?
        {
            variant_conflicts.insert(c.source.clone());
        }
    }
    Ok(Snapshot {
        generation,
        disputed: disputed(db, t.account, &k.source)?,
        variant_conflicts,
        video,
        quality,
        candidates,
    })
}

impl Store {
    /// Advisory decision. Do not hold a SQLite lock across disk verification.
    pub fn dedup(
        &self,
        target: Origin,
        intent: Intent,
        features: Features,
        indexed: &[Indexed],
    ) -> Result<Report> {
        decide(target, intent, features, indexed, |target, digest, ids| {
            self.call(move |db| {
                let tx = db.transaction()?;
                snapshot(&tx, &target, digest.as_deref(), &ids)
            })
        })
    }
}

/// Subscription router variant. Uses the caller's snapshot; never re-enters Store.
pub(crate) fn decide_in(
    tx: &rusqlite::Transaction<'_>,
    target: Origin,
    intent: Intent,
    features: Features,
    indexed: &[Indexed],
) -> Result<Report> {
    decide(target, intent, features, indexed, |target, digest, ids| {
        snapshot(tx, &target, digest.as_deref(), &ids)
    })
}

fn decide(
    target: Origin,
    intent: Intent,
    features: Features,
    indexed: &[Indexed],
    load: impl Fn(Origin, Option<String>, String) -> Result<Snapshot>,
) -> Result<Report> {
    let previews: HashMap<_, _> = indexed
        .iter()
        .filter(|i| i.account == target.ticket.account)
        .map(|i| (i.local_id, i))
        .collect();
    let ids = serde_json::json!(previews.keys().collect::<Vec<_>>()).to_string();
    let digest = features
        .sha256
        .map(|hash| hash.iter().map(|b| format!("{b:02x}")).collect::<String>());
    let read = || load(target.clone(), digest.clone(), ids.clone());
    let before = read()?;
    let disputed = before.disputed;
    let mut covers = HashMap::new();
    for c in &before.candidates {
        if let Some(cover) = previews
            .get(&c.id)
            .filter(|p| p.digest == c.digest)
            .and_then(|p| p.preview.cover)
        {
            let (first, common) = covers.entry(cover.dhash).or_insert((&c.digest, false));
            *common |= *first != &c.digest;
        }
    }
    let mut matches = Vec::new();
    for c in &before.candidates {
        let candidate = Origin {
            ticket: Ticket {
                peer: c.peer,
                revision: c.revision,
                ..target.ticket
            },
            file: FileKey {
                key: Key {
                    message: c.message,
                    item: 0,
                },
                version: c.version.clone(),
                source: c.source.clone(),
            },
        };
        let preview = previews
            .get(&c.id)
            .filter(|p| p.digest == c.digest)
            .map(|p| p.preview);
        let mut decision = Decision {
            candidate,
            relation: Relation::Inconclusive,
            evidence: vec![],
            conflicts: vec![],
            local_id: None,
            reusable: false,
        };
        let k = &target.file;
        let replacement = c.peer == target.ticket.peer
            && decision.candidate.file.key == k.key
            && c.version != k.version;
        if replacement {
            decision.conflicts.push(Conflict::Replacement);
        }
        let same_source = c.source == k.source;
        if same_source {
            decision.evidence.push(Evidence::MediaId);
            if disputed && digest.is_none() {
                decision.conflicts.push(Conflict::Digest);
            }
        }
        if let Some(hash) = &digest {
            if hash == &c.digest {
                decision.evidence.push(Evidence::Digest);
            } else {
                decision.conflicts.push(Conflict::Digest);
            }
        }
        if let Some(bytes) = features.bytes {
            if u64::try_from(c.bytes) == Ok(bytes) && bytes > 0 {
                decision.evidence.push(Evidence::Bytes);
            } else {
                decision.conflicts.push(Conflict::Bytes);
            }
        }
        let exact = (same_source || decision.evidence.contains(&Evidence::Digest))
            && decision.conflicts.is_empty();
        if exact {
            decision.relation = Relation::Exact;
        } else if let Some(mut other) = preview {
            if let Some(cover) = &mut other.cover
                && covers[&cover.dhash].1
            {
                cover.weak = true;
            }
            decision.compare_preview(&features.preview, &other);
        }
        decision.quality(&before, c, k, intent);
        if decision.relation == Relation::Exact {
            decision.reusable = source_allowed(intent, same_source, disputed, digest.is_some());
        } else if decision.reusable
            && (disputed || before.variant_conflicts.contains(&c.source) || digest.is_some())
        {
            if !decision.conflicts.contains(&Conflict::Digest) {
                decision.conflicts.push(Conflict::Digest);
            }
            decision.reusable = false;
        }
        if matches!(
            decision.relation,
            Relation::Exact | Relation::OtherQuality | Relation::Similar | Relation::CoverOnly
        ) {
            decision.local_id =
                super::sharing::verified_file(&c.root, &c.path, &c.relative, c.bytes, &c.digest)
                    .ok()
                    .map(|_| c.id);
            if decision.local_id.is_none() {
                decision.conflicts.push(Conflict::Unavailable);
                decision.reusable = false;
                if decision.relation == Relation::Exact {
                    decision.relation = Relation::Inconclusive;
                }
            }
        }
        matches.push(decision);
    }
    if before != read()? {
        return Err(Error::StalePage);
    }
    Ok(Report { target, matches })
}

impl Decision {
    fn quality(&mut self, snapshot: &Snapshot, c: &Candidate, target: &FileKey, intent: Intent) {
        let different_source = c.source != target.source;
        let explicit = intent == Intent::Explicit && different_source;
        if explicit {
            self.conflicts.push(Conflict::ExplicitSource);
        }
        if self.relation == Relation::Exact {
            return;
        }
        if !snapshot.video || !different_source || c.version != target.version {
            return;
        }
        self.evidence.push(Evidence::Version);
        self.relation = Relation::OtherQuality;
        // Intake labels the short edge as Np. "original" without dimensions is
        // not proof of higher quality. Different variants normally differ in bytes.
        let edge = |q: &str| q.strip_suffix('p')?.parse::<u32>().ok().filter(|n| *n > 0);
        if let (Some(existing), Some(wanted)) = (edge(&c.quality), edge(&snapshot.quality))
            && existing > wanted
        {
            self.evidence.push(Evidence::HigherQuality);
            self.reusable = !explicit && !self.conflicts.contains(&Conflict::Duration);
        }
    }
}

#[cfg(test)]
mod tests;
