//! A request-local projection. Only page members need the full display JSON (including posters).
use super::*;
use std::collections::{BTreeMap, HashMap};
#[derive(PartialEq, Debug)]
pub(super) struct Snapshot {
    fence: (i64, i64),
    groups: Vec<(i64, i64, String, bool)>,
}

pub(super) fn snapshot(db: &Connection, account: i64, root: &str) -> Result<Snapshot> {
    let fence = fence(db, account, root)?;
    // Only access changes invalidate an in-flight read. A regular background
    // page commit can advance the catalog without changing visibility.
    let mut stmt = db.prepare(
        "SELECT t.peer,t.revision,t.permission,
        coalesce(json_extract(t.dialog,'$.protected'),0) FROM tracked_groups t
        WHERE t.account=? AND t.removed_at IS NULL ORDER BY t.peer",
    )?;
    let groups = stmt
        .query_map([account], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Snapshot { fence, groups })
}

pub(super) fn read_snapshot(
    path: &Path,
    account: i64,
    root: &str,
    expected: &Snapshot,
    query: Query,
) -> Result<Value> {
    #[cfg(unix)]
    let path = crate::storage::unix::database(path, false).map_err(|_| Error::UnsafeSqlite)?;
    let mut db = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let tx = db.transaction()?;
    if snapshot(&tx, account, root)? != *expected {
        return Err(Error::StalePage);
    }
    page(&tx, account, query, expected.fence.0, expected.fence.1)
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Post {
    Album(i64, i64),
    Single(i64, i32),
}

impl Post {
    fn new(peer: i64, message: i32, album: Option<String>) -> Self {
        // Telegram grouped IDs are signed 64-bit integers, usually serialized as strings.
        if let Some(raw) = album
            && let Ok(n) = raw.parse::<i64>()
            && n != 0
            && n.to_string() == raw
        {
            return Self::Album(peer, n);
        }
        Self::Single(peer, message)
    }

    fn key(self, account: i64) -> String {
        match self {
            Self::Album(peer, id) => format!("{account}:{peer}:a:{id}"),
            Self::Single(peer, id) => format!("{account}:{peer}:m:{id}"),
        }
    }
}

fn normalize(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\u{ff01}'..='\u{ff5e}' => ((c as u32 - 0xfee0) as u8 as char).to_ascii_lowercase(),
            _ => c.to_ascii_lowercase(),
        })
        .collect()
}

// attachment_filter limits searches to 32 terms. A set bit is evidence for one term,
// not a relevance score; album members can contribute different parts of the AND.
fn hits(terms: &[String], field: &str) -> u32 {
    if terms.is_empty() || field.is_empty() {
        return 0;
    }
    let text = normalize(field);
    terms.iter().enumerate().fold(0, |mask, (i, term)| {
        if text.contains(term) {
            mask | (1 << i)
        } else {
            mask
        }
    })
}

struct Member {
    id: i64,
    message: i32,
    item: i32,
    published: i64,
    bytes: i64,
    category: usize,
    eligible: bool,
    name: u32,
    caption: u32,
    media: Option<String>,
}

struct Projection {
    posts: HashMap<Post, Vec<Member>>,
    // Only a complete filename match can travel to another post. Never join
    // partial terms from unrelated posts, or propagate an album's caption.
    names: HashMap<String, (Post, String)>,
    required: u32,
}

fn project(db: &Connection, input: &Query, filter: Filter) -> Result<Projection> {
    let terms: Vec<_> = input.text.split_whitespace().map(normalize).collect();
    let required = ((1_u64 << terms.len()) - 1) as u32;
    let mut posts = HashMap::<Post, Vec<Member>>::new();
    let mut names = HashMap::new();
    let mut args = filter.args;
    // Apply restrictions before collecting any text or media identities. The source
    // list can contain additional renditions of the current durable version.
    let blocked = if input.blocked_media.is_empty() {
        String::new()
    } else {
        args.push(json!(input.blocked_media).to_string().into());
        format!(
            " AND NOT EXISTS (SELECT 1 FROM catalog_sources s
            WHERE s.resource=c.id AND s.version=c.current_version
            AND s.source IN (SELECT value FROM json_each(?{0})))
            AND NOT EXISTS (SELECT 1 FROM json_each(c.metadata,'$.variants') v
            WHERE json_extract(v.value,'$.media_id') IN (SELECT value FROM json_each(?{0})))
            AND coalesce(json_extract(c.metadata,'$.media_id'),c.current_version)
                NOT IN (SELECT value FROM json_each(?{0}))",
            args.len()
        )
    };
    // Keep filter eligibility separate from visibility: an ineligible sibling
    // can still provide caption context and must be returned with its album.
    let sql = format!("{ITEMS} SELECT c.id,peer,message,item,published,category,coalesce(bytes,-1),
        CASE WHEN json_type(metadata,'$.album') IN ('text','integer')
             THEN cast(json_extract(metadata,'$.album') AS TEXT) END,
        json_extract(metadata,'$.media_id'),filename,
        coalesce(json_extract(metadata,'$.caption'),'') || char(10) ||
        coalesce(json_extract(metadata,'$.description'),'') || char(10) ||
        coalesce(json_extract(metadata,'$.text'),''), EXISTS(SELECT 1 {})
        FROM classified c JOIN catalog_roots r ON r.account=?1
        WHERE permission='allowed' AND removed_at IS NULL AND remote IN ('normal','replaced')
        AND c.peer NOT IN (SELECT peer FROM tracked_groups WHERE account=?1 AND json_extract(dialog,'$.protected')=1)
        {blocked}", filter.predicate);
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(&args))?;
    while let Some(r) = rows.next()? {
        let message = r.get(2)?;
        let post = Post::new(r.get(1)?, message, r.get(7)?);
        let category: String = r.get(5)?;
        let category = CATEGORIES
            .iter()
            .position(|&k| k == category)
            .ok_or(Error::StalePage)?;
        let mut name = 0;
        let mut media = None;
        if required != 0 && !input.caption_only {
            let filename = r.get::<_, Option<String>>(9)?.unwrap_or_default();
            name = hits(&terms, &filename);
            media = r
                .get::<_, Option<String>>(8)?
                .filter(|s| !s.trim().is_empty());
            if name == required
                && let Some(id) = media.take()
            {
                names.entry(id).or_insert((post, filename));
            }
        }
        let caption = if input.filters.filename_only || required == 0 {
            0
        } else {
            hits(&terms, &r.get::<_, String>(10)?)
        };
        posts.entry(post).or_default().push(Member {
            id: r.get(0)?,
            message,
            item: r.get(3)?,
            published: r.get(4)?,
            bytes: r.get(6)?,
            category,
            eligible: r.get(11)?,
            name,
            caption,
            media,
        });
    }
    Ok(Projection {
        posts,
        names,
        required,
    })
}

pub(super) fn page(
    db: &Connection,
    account: i64,
    mut input: Query,
    epoch: i64,
    generation: i64,
) -> Result<Value> {
    // Even a client setting includeRemoved cannot expand message search to untracked groups.
    input.include_removed = false;
    let filter = attachment_filter(account, &mut input, epoch, generation)?;
    let peer = peer_id(input.peer.as_deref())?;
    let (complete, total) = coverage(db, account, peer, false)?;
    let limit = input.limit.unwrap_or(24).clamp(1, 200);
    let Projection {
        posts,
        names,
        required,
    } = project(db, &input, filter)?;
    let reference = |post: Post, m: &Member| {
        names
            .get(m.media.as_ref()?)
            .filter(|(other, _)| *other != post)
            .map(|(_, name)| name)
    };
    let mut totals = [0usize; CATEGORIES.len()];
    let mut page = BTreeMap::new();
    let category = CATEGORIES
        .iter()
        .position(|&k| k == input.filters.category)
        .ok_or(Error::StalePage)?;
    for (post, members) in posts {
        let captions = members.iter().fold(0, |mask, m| mask | m.caption);
        let mut matched = captions;
        let mut kinds = [false; CATEGORIES.len()];
        let mut largest = -1;
        for m in &members {
            let name = if reference(post, m).is_some() {
                required
            } else {
                m.name
            };
            matched |= name;
            // A caption describes the post. A filename describes only its own
            // attachment: don't satisfy a video filter with an unrelated picture.
            if m.eligible && (captions == required || name != 0) {
                kinds[0] = true;
                kinds[if matches!(CATEGORIES[m.category], "video" | "image" | "gif") {
                    1
                } else {
                    2
                }] = true;
                kinds[m.category] = true;
                largest = largest.max(m.bytes);
            }
        }
        if matched != required {
            continue;
        }
        for (n, hit) in totals.iter_mut().zip(kinds) {
            *n += usize::from(hit);
        }
        if !kinds[category] {
            continue;
        }
        let (published, id) = members.iter().map(|m| (m.published, m.id)).max().unwrap();
        let rank = match input.filters.sort.as_str() {
            "oldest" => published.saturating_neg(),
            "largest" => largest,
            _ => published,
        };
        if input
            .after
            .as_ref()
            .is_some_and(|a| (rank, id) >= (a.rank, a.id))
        {
            continue;
        }
        page.insert((rank, id), (post, published, members));
        if page.len() > limit + 1 {
            page.pop_first();
        }
    }
    let more = page.len() > limit;
    let mut after = None;
    let mut posts = Vec::new();
    let mut line = 0;
    let mut stmt = db.prepare(&format!(
        "{ITEMS} SELECT c.id,0,{ROW_COLUMNS}
        FROM classified c JOIN catalog_roots r ON r.account=?1 WHERE c.id=?4"
    ))?;
    for ((rank, id), (post, published, mut members)) in page.into_iter().rev().take(limit) {
        members.sort_unstable_by_key(|m| (m.message, m.item));
        let mut rows = Vec::with_capacity(members.len());
        for m in members {
            let mut found = stmt.query(params![account, peer, false, m.id])?;
            let r = found.next()?.ok_or(Error::StalePage)?;
            line += 1;
            let mut row = search_row(r, line)?;
            if r.get_ref(2)? == rusqlite::types::ValueRef::Null {
                row["downloadBlocked"] = json!("缺少远端信息");
            }
            let original = reference(post, &m);
            row["nameHit"] = json!(m.name != 0 && original.is_none());
            row["captionHit"] = json!(m.caption != 0);
            row["referenceHit"] = json!(original.is_some());
            if let Some(name) = original {
                row["matchedName"] = json!(name);
            }
            rows.push(row);
        }
        posts.push(json!({"key":post.key(account),"published":published,"rows":rows}));
        if more {
            after = Some(Cursor {
                rank,
                id,
                epoch,
                generation,
            });
        }
    }
    let counts: serde_json::Map<_, _> = CATEGORIES
        .iter()
        .zip(totals)
        .map(|(k, n)| ((*k).to_owned(), json!(n)))
        .collect();
    Ok(
        json!({"rows":[],"posts":posts,"matched":totals[category],"counts":counts,
              "after":after,"total":total,"complete":complete}),
    )
}
