//! Read-only catalog search; preferences are independent of subscription rules.
pub(crate) const SCHEMA: &str = "
CREATE TABLE catalog_preferences(
 account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL CHECK(peer<=0),
 settings TEXT NOT NULL CHECK(json_valid(settings)), PRIMARY KEY(account,peer)
) STRICT;";

use super::*;
use serde_json::{Value, json};

use rusqlite::types::Value as Sql;

mod messages;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    #[default]
    All,
    Undownloaded,
    Downloading,
    Downloaded,
    Favorite,
    Similar,
    Unavailable,
    Missing,
}

fn status_predicate(status: &Status) -> String {
    // Match the same account, source, current version and canonical volume as receipts.
    let task = |condition: &str| {
        format!(
            r"EXISTS(SELECT 1 FROM tasks q JOIN catalog_sources s
        ON s.resource=c.id AND s.version=c.current_version AND s.source=q.media
        WHERE c.item=0 AND q.account=?1 AND q.peer=c.peer AND q.message=c.message
        AND CASE WHEN substr(q.root,2,2)=':\' THEN '\\?\'||q.root ELSE q.root END=r.root
        AND {condition})"
        )
    };
    let file = |condition: &str| {
        format!(
            "EXISTS(SELECT 1 FROM catalog_files f WHERE f.resource=c.id AND f.version=c.current_version AND f.root=r.root AND {condition})"
        )
    };
    let active = "q.state IN ('waiting','downloading','cooldown')";
    match status {
        Status::All => "1".into(),
        Status::Downloaded => file("f.missing=0"),
        Status::Missing => format!("{} AND NOT {}", file("f.missing=1"), file("f.missing=0")),
        Status::Undownloaded => format!("NOT {} AND NOT {}", file("1"), task(active)),
        Status::Downloading => task(active),
        Status::Favorite => task("q.favorite=1"),
        Status::Similar => task("q.dedup_mark=1"),
        Status::Unavailable => {
            "(permission<>'allowed' OR remote IN ('deleted','denied','unknown'))".into()
        }
    }
}
const CATEGORIES: [&str; 10] = [
    "all", "media", "files", "video", "image", "gif", "audio", "archive", "document", "other",
];

// Join exactly one current version; source and receipt fanout must not change cardinality.
pub(super) const ITEMS: &str = "WITH raw AS (
 SELECT i.id,i.message,i.item,i.published,i.current_version,i.remote,i.kind,i.title,
 t.peer,t.removed_at,t.permission,json_extract(t.dialog,'$.title') source_title,json_extract(t.dialog,'$.protected') protected,
 d.metadata,json_extract(d.metadata,'$.name') filename,json_extract(d.metadata,'$.size') bytes,
 min(json_extract(d.metadata,'$.width'),json_extract(d.metadata,'$.height')) edge
 FROM tracked_groups t JOIN catalog_groups g USING(account,peer)
 JOIN catalog_items i ON i.scope=g.id
 LEFT JOIN catalog_display d ON d.resource=i.id AND d.version=i.current_version
 WHERE t.account=?1 AND (?2 IS NULL OR t.peer=?2) AND (?3 OR t.removed_at IS NULL)
 AND (i.remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id))
), classified AS (SELECT *, CASE
 WHEN kind<>'other' THEN kind
 WHEN lower(filename) GLOB '*.mp4' OR lower(filename) GLOB '*.mkv' OR lower(filename) GLOB '*.mov' OR lower(filename) GLOB '*.webm' OR lower(filename) GLOB '*.avi' THEN 'video'
 WHEN lower(filename) GLOB '*.gif' THEN 'gif'
 WHEN lower(filename) GLOB '*.jpg' OR lower(filename) GLOB '*.jpeg' OR lower(filename) GLOB '*.png' OR lower(filename) GLOB '*.webp' THEN 'image'
 WHEN lower(filename) GLOB '*.mp3' OR lower(filename) GLOB '*.flac' OR lower(filename) GLOB '*.ogg' OR lower(filename) GLOB '*.wav' OR lower(filename) GLOB '*.m4a' THEN 'audio'
 WHEN lower(filename) GLOB '*.zip' OR lower(filename) GLOB '*.7z' OR lower(filename) GLOB '*.rar' OR lower(filename) GLOB '*.tar' OR lower(filename) GLOB '*.gz' OR lower(filename) GLOB '*.xz' THEN 'archive'
 WHEN lower(filename) GLOB '*.pdf' OR lower(filename) GLOB '*.doc' OR lower(filename) GLOB '*.docx' OR lower(filename) GLOB '*.txt' OR lower(filename) GLOB '*.xlsx' OR lower(filename) GLOB '*.xls' OR lower(filename) GLOB '*.pptx' OR lower(filename) GLOB '*.csv' OR lower(filename) GLOB '*.epub' THEN 'document'
 ELSE 'other' END category FROM raw) ";

#[derive(Debug, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    status: Status,
    category: String,
    sort: String,
    filename_only: bool,
    always_media: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_edge: Option<u64>,
}
impl Settings {
    fn check(&mut self, group: bool) -> Result<()> {
        if self.category.is_empty() {
            self.category = if group { "media" } else { "all" }.into();
        }
        if self.sort.is_empty() {
            self.sort = "newest".into();
        }
        if !CATEGORIES.contains(&self.category.as_str())
            || !matches!(self.sort.as_str(), "newest" | "oldest" | "largest")
            || self.from.zip(self.to).is_some_and(|(a, b)| a > b)
            || self
                .min_bytes
                .zip(self.max_bytes)
                .is_some_and(|(a, b)| a > b)
            || [
                self.from,
                self.to,
                self.min_bytes,
                self.max_bytes,
                self.min_edge,
            ]
            .into_iter()
            .flatten()
            .any(|x| x > 9_007_199_254_740_991)
        {
            return Err(Error::StalePage);
        }
        Ok(())
    }
}
#[derive(Debug, Deserialize, Serialize)]
pub struct Cursor {
    rank: i64,
    id: i64,
    epoch: i64,
    generation: i64,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Query {
    pub(super) peer: Option<String>,
    include_removed: bool,
    messages: bool,
    blocked_media: Vec<String>,
    caption_only: bool,
    text: String,
    limit: Option<usize>,
    favorite_keys: Option<Vec<(String, i32, String)>>,
    after: Option<Cursor>,
    #[serde(flatten)]
    filters: Settings,
}
pub(super) fn peer_id(peer: Option<&str>) -> Result<Option<i64>> {
    peer.map(|s| {
        s.parse::<i64>()
            .ok()
            .filter(|n| *n < 0 && n.to_string() == s)
            .ok_or(Error::StalePage)
    })
    .transpose()
}
pub(super) fn fence(db: &Connection, account: i64, root: &str) -> Result<(i64, i64)> {
    active(db, account)?;
    db.query_row("SELECT epoch,generation FROM catalog_roots CROSS JOIN login_generation WHERE account=? AND root=? AND (SELECT count(*) FROM active_accounts)=1",params![account,root],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(Error::StalePage)
}
pub(super) struct Filter {
    pub predicate: String,
    pub args: Vec<Sql>,
    pub rank: &'static str,
}

pub(super) fn filter(
    account: i64,
    input: &mut Query,
    epoch: i64,
    generation: i64,
) -> Result<Filter> {
    let mut result = attachment_filter(account, input, epoch, generation)?;
    let fields = if input.filters.filename_only {
        "coalesce(filename,'')"
    } else {
        "coalesce(filename,'')||char(10)||title||char(10)||coalesce(json_extract(metadata,'$.title'),'')||char(10)||coalesce(json_extract(metadata,'$.caption'),'')||char(10)||coalesce(json_extract(metadata,'$.description'),'')"
    };
    for term in input.text.split_whitespace() {
        result
            .predicate
            .push_str(&format!(" AND instr(lower({fields}),lower(?))>0"));
        result.args.push(term.to_owned().into());
    }
    Ok(result)
}

fn attachment_filter(
    account: i64,
    input: &mut Query,
    epoch: i64,
    generation: i64,
) -> Result<Filter> {
    let peer = peer_id(input.peer.as_deref())?;
    if input.text.len() > 2048
        || input.text.split_whitespace().count() > 32
        || input
            .after
            .as_ref()
            .is_some_and(|a| (a.epoch, a.generation) != (epoch, generation))
    {
        return Err(Error::StalePage);
    }
    let f = &mut input.filters;
    f.check(peer.is_some())?;
    let mut predicate = String::from(
        " WHERE (?4 IS NULL OR bytes>=?4) AND (?5 IS NULL OR bytes<=?5) AND (?6 IS NULL OR published>=?6) AND (?7 IS NULL OR published<=?7) AND (?8 IS NULL OR edge>=?8)",
    );
    predicate.push_str(" AND ");
    // Current workspace favorites include remote-only resources without tasks.
    // Bind the snapshot as one JSON array (not an interpolated IN clause).
    if matches!(f.status, Status::Favorite) && input.favorite_keys.is_some() {
        predicate.push_str("c.item=0 AND EXISTS(SELECT 1 FROM json_each(?9) k JOIN catalog_sources s ON s.resource=c.id AND s.version=c.current_version AND s.source=json_extract(k.value,'$[2]') WHERE json_extract(k.value,'$[0]')=cast(c.peer AS TEXT) AND json_extract(k.value,'$[1]')=c.message)");
    } else {
        predicate.push_str(&status_predicate(&f.status));
    }
    let mut args: Vec<Sql> = vec![account.into(), peer.into(), input.include_removed.into()];
    args.extend(
        [f.min_bytes, f.max_bytes, f.from, f.to, f.min_edge]
            .map(|x| Sql::from(x.map(|v| v as i64))),
    );
    if let Some(keys) = &input.favorite_keys
        && matches!(f.status, Status::Favorite)
    {
        args.push(json!(keys).to_string().into());
    }
    let rank = match f.sort.as_str() {
        "largest" => "coalesce(bytes,-1)",
        "oldest" => "-published",
        _ => "published",
    };
    Ok(Filter {
        predicate,
        args,
        rank,
    })
}

impl Filter {
    pub(super) fn category(&mut self, input: &Query) {
        let f = &input.filters;
        let predicate = &mut self.predicate;
        let args = &mut self.args;
        match f.category.as_str() {
            "all" => {}
            "media" => predicate.push_str(" AND category IN ('video','image','gif')"),
            "files" => predicate.push_str(" AND category NOT IN ('video','image','gif')"),
            _ => {
                predicate.push_str(" AND category=?");
                args.push(f.category.clone().into());
            }
        }
    }
}

// Feed and anchor use exactly the same classified rows, ordering and keyset.
// Rehydrate cards via feed_page's trusted version/local model, not search's
// deliberately read-only DTO (which must never authorize a download).
pub(super) fn feed_cards(
    db: &Connection,
    t: Ticket,
    mut input: Query,
    limit: usize,
) -> Result<(Vec<Card>, Option<Cursor>)> {
    let (_, root) = scope(db, t)?;
    let (epoch, generation) = fence(db, t.account, &root)?;
    input.peer = Some(t.peer.to_string());
    let mut f = filter(t.account, &mut input, epoch, generation)?;
    f.category(&input);
    let Filter {
        mut predicate,
        mut args,
        rank,
    } = f;
    if let Some(a) = input.after {
        predicate.push_str(&format!(" AND ({rank},id)<(?,?)"));
        args.extend([Sql::from(a.rank), a.id.into()]);
    }
    let sql=format!("{ITEMS} SELECT id,{rank},message,item,published,category,title,current_version,remote,
        (SELECT count(*) FROM catalog_versions WHERE resource=c.id),
        (SELECT max(CASE WHEN root<>r.root THEN 1 WHEN missing THEN 2 ELSE 3 END) FROM catalog_files WHERE resource=c.id AND version=current_version)
        FROM classified c JOIN catalog_roots r ON r.account=?1 {predicate} ORDER BY {rank} DESC,id DESC LIMIT {}",limit+1);
    let mut stmt = db.prepare(&sql)?;
    let mut found = stmt.query(rusqlite::params_from_iter(&args))?;
    let mut cards = Vec::new();
    let mut cursor = None;
    while let Some(r) = found.next()? {
        if cards.len() == limit {
            return Ok((cards, cursor));
        }
        cursor = Some(Cursor {
            epoch,
            generation,
            id: r.get(0)?,
            rank: r.get(1)?,
        });
        cards.push(Card {
            key: Key {
                message: r.get(2)?,
                item: r.get(3)?,
            },
            published: r.get(4)?,
            kind: variant(r, 5)?,
            title: r.get(6)?,
            origin: t.peer.to_string(),
            version: r.get(7)?,
            remote: variant(r, 8)?,
            versions: r.get(9)?,
            local: match r.get::<_, Option<i64>>(10)? {
                Some(3) => Local::Available,
                Some(2) => Local::Missing,
                Some(1) => Local::OtherDirectory,
                _ => Local::None,
            },
        });
    }
    Ok((cards, None))
}

pub(crate) fn search(db: &Connection, account: i64, root: &str, mut input: Query) -> Result<Value> {
    let (epoch, generation) = fence(db, account, root)?;
    if input.messages {
        return messages::page(db, account, input, epoch, generation);
    }
    let mut filter = filter(account, &mut input, epoch, generation)?;
    let peer = peer_id(input.peer.as_deref())?;
    let limit = input.limit.unwrap_or(80).clamp(1, 200);
    let (complete, total) = coverage(db, account, peer, input.include_removed)?;
    let mut counts = json!({});
    for key in CATEGORIES {
        counts[key] = json!(0);
    }
    let mut grouped=db.prepare(&format!("{ITEMS} SELECT category,count(*) FROM classified c JOIN catalog_roots r ON r.account=?1 {} GROUP BY category",filter.predicate))?;
    let mut groups = grouped.query(rusqlite::params_from_iter(&filter.args))?;
    while let Some(r) = groups.next()? {
        let key: String = r.get(0)?;
        let n: i64 = r.get(1)?;
        for k in [
            &key[..],
            "all",
            if matches!(key.as_str(), "video" | "image" | "gif") {
                "media"
            } else {
                "files"
            },
        ] {
            counts[k] = json!(counts[k].as_i64().unwrap_or_default() + n);
        }
    }
    filter.category(&input);
    let Filter {
        mut predicate,
        mut args,
        rank,
    } = filter;
    let f = &input.filters;
    if let Some(a) = input.after {
        predicate.push_str(&format!(" AND ({rank},id)<(?,?)"));
        args.extend([Sql::from(a.rank), a.id.into()]);
    }
    let sql = format!(
        "{ITEMS} SELECT id,{rank},{ROW_COLUMNS},protected FROM classified c JOIN catalog_roots r ON r.account=?1 {predicate} ORDER BY {rank} DESC,id DESC LIMIT {}",
        limit + 1
    );
    let mut stmt = db.prepare(&sql)?;
    let mut found = stmt.query(rusqlite::params_from_iter(&args))?;
    let mut rows = Vec::new();
    let mut cursor = None;
    let mut more = false;
    while let Some(r) = found.next()? {
        if rows.len() == limit {
            more = true;
            break;
        }
        cursor = Some(Cursor {
            id: r.get(0)?,
            rank: r.get(1)?,
            epoch,
            generation,
        });
        let mut row = search_row(r, rows.len() + 1)?;
        // The flat list is read-only for downloads, not for playback. Keep
        // any original source restriction separate from this UI restriction.
        row["previewAllowed"] = json!(
            r.get_ref(16)? == rusqlite::types::ValueRef::Integer(0)
                && row["downloadBlocked"].is_null()
                && row["size"].as_u64().is_some_and(|n| n > 0)
                && row["removed"] == false
                && matches!(
                    row["catalog"]["remote"].as_str(),
                    Some("normal" | "replaced")
                )
        );
        row["downloadBlocked"] = json!("请定位到原群核验后下载");
        rows.push(row);
    }
    Ok(
        json!({"rows":rows,"matched":counts[&f.category],"counts":counts,"after":cursor.filter(|_|more),"total":total,"complete":complete}),
    )
}

const ROW_COLUMNS: &str = "metadata,peer,message,item,current_version,published,category,source_title,removed_at IS NOT NULL,CASE WHEN remote='deleted' THEN remote WHEN permission='unknown' THEN 'unknown' WHEN permission<>'allowed' THEN 'denied' ELSE remote END,title,
 (SELECT count(*) FROM catalog_versions WHERE resource=c.id),
 (SELECT max(CASE WHEN root<>r.root THEN 1 WHEN missing THEN 2 ELSE 3 END) FROM catalog_files WHERE resource=c.id AND version=current_version),
 (SELECT json_group_array(source) FROM catalog_files f WHERE resource=c.id AND version=current_version AND f.root=r.root AND missing=0)";

fn search_row(r: &rusqlite::Row<'_>, line: usize) -> Result<Value> {
    let mut row: Value = serde_json::from_str(
        &r.get::<_, Option<String>>(2)?
            .unwrap_or_else(|| "{}".into()),
    )
    .map_err(|_| Error::StalePage)?;
    if !row.is_object() {
        return Err(Error::StalePage);
    }
    let peer = r.get::<_, i64>(3)?.to_string();
    let version: String = r.get(6)?;
    let kind: String = r.get(8)?;
    row["line"] = json!(line);
    row["peer"] = json!(peer);
    row["message_id"] = json!(r.get::<_, i32>(4)?);
    if row["media_id"].is_null() {
        row["media_id"] = json!(version);
    }
    row["date"] = json!(r.get::<_, i64>(7)?);
    row["kind"] = json!(match kind.as_str() {
        "image" => "photo",
        "video" | "audio" | "gif" => &kind,
        _ => "file",
    });
    row["sourceTitle"] = json!(
        r.get::<_, Option<String>>(9)?
            .filter(|s| !s.is_empty())
            .unwrap_or(peer)
    );
    row["removed"] = json!(r.get::<_, bool>(10)?);
    if row["name"].as_str().is_none_or(|s| s.trim().is_empty()) {
        row["name"] = json!("未命名资源");
    }
    if row["title"].is_null() {
        row["title"] = json!(r.get::<_, String>(12)?);
    }
    let local = match r.get::<_, Option<i64>>(14)? {
        Some(3) => Local::Available,
        Some(2) => Local::Missing,
        Some(1) => Local::OtherDirectory,
        _ => Local::None,
    };
    let sources: Vec<String> =
        serde_json::from_str(&r.get::<_, String>(15)?).map_err(|_| Error::StalePage)?;
    row["catalog"] = json!({"item":r.get::<_,i32>(5)?,"version":version,"versions":r.get::<_,i64>(13)?,"remote":r.get::<_,String>(11)?,"local":local,"sources":sources});
    Ok(row)
}

fn preferences(
    db: &Connection,
    account: i64,
    root: &str,
    peer: Option<&str>,
    settings: Option<Settings>,
) -> Result<Settings> {
    fence(db, account, root)?;
    let id = peer_id(peer)?.unwrap_or(0);
    if id != 0
        && !db
            .prepare("SELECT 1 FROM tracked_groups WHERE account=? AND peer=?")?
            .exists(params![account, id])?
    {
        return Err(Error::StalePage);
    }
    let read = |key: i64| -> Result<Settings> {
        let text: Option<String> = db
            .query_row(
                "SELECT settings FROM catalog_preferences WHERE account=? AND peer=?",
                params![account, key],
                |r| r.get(0),
            )
            .optional()?;
        let mut settings: Settings =
            serde_json::from_str(text.as_deref().unwrap_or("{}")).map_err(|_| Error::StalePage)?;
        settings.check(key != 0)?;
        Ok(settings)
    };
    if let Some(mut s) = settings {
        s.check(id != 0)?;
        db.execute("INSERT INTO catalog_preferences VALUES(?,?,?) ON CONFLICT(account,peer) DO UPDATE SET settings=excluded.settings",params![account,id,json!(s).to_string()])?;
        return Ok(s);
    }
    let mut s = read(id)?;
    if id != 0 {
        s.always_media = read(0)?.always_media;
        if s.always_media {
            s.category = "media".into();
        }
    }
    Ok(s)
}

type Ipc<T> = std::result::Result<T, &'static str>;
pub(super) fn local<T: Send + 'static>(
    app: tauri::AppHandle,
    account: String,
    root: String,
    action: impl FnOnce(&Connection, i64, &str) -> Result<T> + Send + 'static,
) -> Ipc<T> {
    let (db, user, selected) = crate::links::download::context(&app)?;
    if account != user.to_string() || selected != root {
        return Err("账号或目录已改变");
    }
    let canonical = Path::new(&root)
        .canonicalize()
        .ok()
        .and_then(|p| p.into_os_string().into_string().ok())
        .ok_or("目录不可用")?;
    db.call(move |db| {
        let tx = db.transaction()?;
        let result = action(&tx, user, &canonical)?;
        tx.commit()?;
        Ok(result)
    })
    .map_err(|_| "本地索引范围或条件已改变，请重试")
}
// Keep the full-catalog scan off the connection used by the download dispatcher.
// Capture the trusted profile path and fence on the owning connection, then recheck
// account, workspace and group visibility before returning the read-only snapshot.
fn message_search(
    app: tauri::AppHandle,
    account: String,
    root: String,
    query: Query,
) -> Ipc<Value> {
    static READER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    static LATEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    use std::sync::atomic::Ordering;
    const STALE: &str = "消息索引范围已改变，请重新查询";
    let ticket = LATEST.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let _reader = READER.lock().map_err(|_| STALE)?;
    if ticket != LATEST.load(Ordering::SeqCst) {
        return Err(STALE);
    }
    let (store, user, selected) = crate::links::download::context(&app)?;
    if account != user.to_string() || selected != root {
        return Err(STALE);
    }
    let canonical = Path::new(&root)
        .canonicalize()
        .ok()
        .and_then(|p| p.into_os_string().into_string().ok())
        .ok_or(STALE)?;
    let path = crate::workspace::data_dir(&app)?.join("tasks.db");
    let check_root = canonical.clone();
    let expected = store
        .call(move |db| messages::snapshot(db, user, &check_root))
        .map_err(|_| STALE)?;
    let value =
        messages::read_snapshot(&path, user, &canonical, &expected, query).map_err(|_| STALE)?;
    if ticket != LATEST.load(Ordering::SeqCst)
        || store
            .call(move |db| messages::snapshot(db, user, &canonical))
            .map_err(|_| STALE)?
            != expected
    {
        return Err(STALE);
    }
    Ok(value)
}

#[tauri::command]
pub async fn catalog_search(
    app: tauri::AppHandle,
    account: String,
    root: String,
    query: Query,
) -> Ipc<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        if query.messages {
            return message_search(app, account, root, query);
        }
        local(app, account, root, move |db, user, path| {
            search(db, user, path, query)
        })
    })
    .await
    .map_err(|_| "本地搜索异常")?
}
#[tauri::command]
pub async fn catalog_preferences(
    app: tauri::AppHandle,
    account: String,
    root: String,
    peer: Option<String>,
    settings: Option<Settings>,
) -> Ipc<Settings> {
    tauri::async_runtime::spawn_blocking(move || {
        local(app, account, root, move |db, user, path| {
            preferences(db, user, path, peer.as_deref(), settings)
        })
    })
    .await
    .map_err(|_| "本地偏好异常")?
}

fn coverage(
    db: &Connection,
    account: i64,
    peer: Option<i64>,
    include_removed: bool,
) -> Result<(bool, Option<i64>)> {
    // No history is not proof of an empty group. Ranges are merged atomically at commit.
    let mut q=db.prepare("SELECT (SELECT count(*)=1 AND min(lo)=1 FROM catalog_ranges WHERE scope=g.id),
 (SELECT count(*) FROM catalog_items i WHERE scope=g.id AND (remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id))),
 CASE WHEN json_type(t.dialog,'$.resourceCount')='integer' THEN json_extract(t.dialog,'$.resourceCount') END
 FROM tracked_groups t LEFT JOIN catalog_groups g USING(account,peer) WHERE t.account=?1 AND (?2 IS NULL OR t.peer=?2) AND (?3 OR t.removed_at IS NULL)")?;
    let mut rows = q.query(params![account, peer, include_removed])?;
    let mut complete = true;
    let mut total = Some(0i64);
    while let Some(r) = rows.next()? {
        let done: bool = r.get(0)?;
        complete &= done;
        let local: i64 = r.get(1)?;
        let n = if done {
            Some(local)
        } else {
            r.get::<_, Option<i64>>(2)?.filter(|n| *n >= local)
        };
        total = total.zip(n).and_then(|(sum, n)| sum.checked_add(n));
    }
    Ok((complete, total))
}

#[cfg(test)]
mod tests;
