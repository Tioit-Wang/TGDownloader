//! Account and volume scoped desktop read model. Never deserialize a page from the UI.
use super::*;
use serde_json::{Value, json};

pub(crate) const SCHEMA:&str="CREATE TABLE catalog_display(
    resource INTEGER NOT NULL,version TEXT NOT NULL,metadata TEXT NOT NULL CHECK(json_valid(metadata)),
    PRIMARY KEY(resource,version),FOREIGN KEY(resource,version) REFERENCES catalog_versions(resource,version)
) STRICT;";

impl Store {
    // Resolve a library card by its original receipt, not the message number alone.
    // Seek immediately before the exact key so deep links do not scan earlier pages.
    pub(crate) fn library_latest(
        &self,
        t: Ticket,
        local_id: i64,
        message: i32,
        source: String,
    ) -> Result<Value> {
        let (published, title, removed, allowed) = self.call(move |db| {
            let (scope_id, root) = scope(db,t)?;
            db.query_row("SELECT i.published,coalesce(json_extract(g.dialog,'$.title'),cast(g.peer AS TEXT)),g.removed_at IS NOT NULL,g.permission='allowed'
                FROM catalog_matched m JOIN catalog_items i ON i.id=m.resource
                JOIN tracked_groups g ON g.account=m.account AND g.peer=m.peer
                WHERE m.local_id=? AND m.root=? AND m.source=? AND i.scope=? AND i.message=? AND i.item=0",
                params![local_id,root,source,scope_id,message],
                |r| Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?,r.get::<_,bool>(3)?)))
                .optional()?.ok_or(Error::StalePage)
        })?;
        let anchor = Anchor {
            published,
            key: Key { message, item: 1 },
        };
        let mut page = self.feed_page(t, Some(anchor), 1)?;
        let mut row = page["rows"][0].take();
        if row["message_id"] != message || row["catalog"]["item"] != 0 {
            return Err(Error::StalePage);
        }
        row["sourceTitle"] = json!(title);
        row["removed"] = json!(removed);
        if removed || !allowed {
            row["downloadBlocked"] = json!("仅可本地浏览");
            if row["catalog"]["remote"] != "deleted" {
                row["catalog"]["remote"] = json!("denied");
            }
        }
        Ok(row)
    }
    pub(crate) fn feed_page(&self, t: Ticket, after: Option<Anchor>, limit: u32) -> Result<Value> {
        let cards = self.catalog_list(t, None, after, limit)?;
        self.render_feed(t, cards, limit)
    }
    pub(super) fn filtered_feed(&self, t: Ticket, query: search::Query) -> Result<Value> {
        let (cards, cursor) = self.call(move |db| search::feed_cards(db, t, query, 120))?;
        let mut page = self.render_feed(t, cards, 121)?;
        page["after"] = json!(cursor);
        Ok(page)
    }
    fn render_feed(&self, t: Ticket, cards: Vec<Card>, limit: u32) -> Result<Value> {
        let progress = self.catalog_progress(t)?;
        self.call(move|db|{
            let tx=db.transaction()?;
            let (scope_id,root)=scope(&tx,t)?;
            let mut local=tx.prepare("SELECT f.version,f.source,d.metadata FROM catalog_items i JOIN catalog_files f ON f.resource=i.id LEFT JOIN catalog_display d ON d.resource=i.id AND d.version=f.version WHERE i.scope=? AND i.message=? AND i.item=? AND f.root=? AND f.missing=0 ORDER BY f.version,f.source")?;
            let mut q=tx.prepare("SELECT metadata FROM catalog_display d JOIN catalog_items i ON i.id=d.resource AND i.current_version=d.version WHERE scope=? AND message=? AND item=?")?;
            let mut rows=Vec::with_capacity(cards.len());
            let mut bytes=0u64;
            let anchor=cards.last().filter(|_|cards.len()==limit as usize).map(|c|Anchor{published:c.published,key:c.key});
            for card in cards {
                let data:Option<String>=q.query_row(params![scope_id,card.key.message,card.key.item],|r|r.get(0)).optional()?;
                let mut row:Value=match data {
                    Some(text)=>serde_json::from_str(&text).map_err(|_|Error::StalePage)?,
                    None=>json!({"name":card.title,"media_id":card.version,"date":card.published,"kind":card.kind,"downloadBlocked":"请先核验资源"}),
                };
                row["date"]=json!(card.published);
                row["line"]=json!(rows.len()+1);
                row["message_id"]=json!(card.key.message);
                row["peer"]=json!(t.peer.to_string());
                let mut sources=Vec::new();
                let mut previous=Vec::new();
                let mut files=local.query(params![scope_id,card.key.message,card.key.item,root])?;
                while let Some(f)=files.next()? {
                    let version:String=f.get(0)?;
                    let source:String=f.get(1)?;
                    if version==card.version {sources.push(source);continue;}
                    if let Some(text)=f.get::<_,Option<String>>(2)? {
                        let mut old:Value=serde_json::from_str(&text).map_err(|_|Error::StalePage)?;
                        old["catalog"]=json!({"remote":"replaced","local":"available","versions":card.versions,"version":version,"item":card.key.item,"sources":[source],"historical":true});
                        old["downloadBlocked"]=json!("历史版本仅可本地播放");
                        previous.push(old);
                    }
                }
                row["catalog"]=json!({"category":card.kind,"remote":card.remote,"local":card.local,"versions":card.versions,"version":card.version,"item":card.key.item,"sources":sources,"previous":previous});
                if card.versions>1 {
                    row["catalog"]["history"]=json!(versions::history(&tx,scope_id,&root,&card,&row)?);
                }
                if matches!(card.remote,Remote::Deleted|Remote::Denied|Remote::Unknown){row["downloadBlocked"]=json!("远端不可用");}
                bytes+=row["size"].as_u64().unwrap_or(0);
                rows.push(row);
            }
            Ok(json!({"rows":rows,"count":rows.len(),"bytes":bytes,"anchor":anchor,"newest":progress.covered.first().map(|s|s.hi),"next":progress.next.and_then(|n|n.checked_add(1)),"gaps":progress.gaps}))
        })
    }
}

type Ipc<T> = std::result::Result<T, &'static str>;
fn context(
    app: &tauri::AppHandle,
    account: &str,
    peer: &str,
    root: &str,
) -> Ipc<(std::sync::Arc<Store>, Ticket)> {
    let (db, user, selected) = crate::links::download::context(app)?;
    if user.to_string() != account || selected != root {
        return Err("账号或目录已改变");
    }
    let id = peer
        .parse::<i64>()
        .ok()
        .filter(|p| *p < 0 && p.to_string() == peer)
        .ok_or("群组无效")?;
    if !db
        .tracking(user)
        .map_err(|_| "跟踪列表不可用")?
        .groups
        .iter()
        .any(|g| g.peer == peer)
    {
        return Err("无跟踪记录");
    }
    let ticket = db.catalog_ticket(user, id).map_err(|_| "索引范围已改变")?;
    Ok((db, ticket))
}
#[tauri::command]
pub async fn catalog_feed(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    after: Option<Anchor>,
    query: Option<search::Query>,
) -> Ipc<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, t) = context(&app, &account, &peer, &root)?;
        let mut page = match query {
            Some(q) if after.is_none() => db.filtered_feed(t, q),
            Some(_) => return Err("游标冲突"),
            None => db.feed_page(t, after, 120),
        }
        .map_err(|_| "本地索引已更新，请重试")?;
        page["root"] = json!(root);
        page["cooling"] = json!(db.cooling(t.account).map_err(|_| "冷却状态异常")?);
        Ok(page)
    })
    .await
    .map_err(|_| "读取索引异常")?
}
#[tauri::command]
pub async fn catalog_latest(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    id: i64,
    message: i32,
    source: String,
) -> Ipc<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, t) = context(&app, &account, &peer, &root)?;
        db.library_latest(t, id, message, source)
            .map_err(|_| "未找到对应的群组索引，或来源已变更")
    })
    .await
    .map_err(|_| "定位群组版本异常")?
}

#[tauri::command]
pub async fn catalog_folder(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    file: FileKey,
) -> Ipc<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, t) = context(&app, &account, &peer, &root)?;
        let lease = db
            .catalog_playback(t, file)
            .map_err(|_| "本地引用已变化")?
            .ok_or("本地文件缺失或校验失败")?;
        let (path, _) = lease
            .validate(&db, t.account, &root)
            .ok_or("本地引用已变化")?;
        crate::media::open_media(path, true)
    })
    .await
    .map_err(|_| "定位本地文件异常")?
}

#[tauri::command]
pub async fn catalog_image(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    file: FileKey,
) -> Ipc<String> {
    let permit = crate::media::DECODE
        .acquire()
        .await
        .map_err(|_| "缩略图服务关闭")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let (db, t) = context(&app, &account, &peer, &root)?;
        db.catalog_playback(t, file)
            .map_err(|_| "本地引用已变化")?
            .ok_or("本地文件缺失或校验失败")?
            .image(&db, t.account, &root)
    })
    .await
    .map_err(|_| "读取本地图片异常")?
}

#[tauri::command]
pub async fn catalog_local(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    root: String,
    file: FileKey,
) -> Ipc<i64> {
    tauri::async_runtime::spawn_blocking(move || {
        let (db, t) = context(&app, &account, &peer, &root)?;
        use tauri::Manager;
        let lease = db
            .catalog_playback(t, file)
            .map_err(|_| "本地引用已变化")?
            .ok_or("本地文件缺失或校验失败")?;
        app.state::<crate::media::video::LocalPlayback>()
            .insert(lease)
    })
    .await
    .map_err(|_| "核验本地文件异常")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durable_feed_reopens_with_metadata_and_keeps_download_on_denial() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("db");
        let db = Store::open(&path).unwrap();
        db.register(1, "a".repeat(64)).unwrap();
        db.catalog_select_root(1, tmp.path()).unwrap();
        let t = db.catalog_ticket(1, -7).unwrap();
        let raw = json!({"items":[{"id":3,"date":42,"chat":{"id":"-7","protected":false},"protected":false,"media":{"id":"document:1","kind":"video","mime":"video/mp4","size":3,"name":"fixture.mp4"}}],"next_cursor":3});
        let (page, rows) = crate::links::intake::scanned_page(t, raw, None)
            .unwrap()
            .unwrap();
        let mut forged = rows.clone();
        forged[0]["peer"] = json!("-8");
        assert!(db.catalog_commit_preview(t, page.clone(), forged).is_err());
        assert_eq!(db.catalog_progress(t).unwrap().rows, 0);
        let t = db.catalog_commit_preview(t, page, rows).unwrap();
        let file = FileKey {
            key: Key {
                message: 3,
                item: 0,
            },
            source: "document:1".into(),
            version: "document:1".into(),
        };
        std::fs::write(tmp.path().join("fixture.mp4"), b"abc").unwrap();
        db.catalog_attach(
            t,
            file,
            "fixture.mp4".into(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
        )
        .unwrap();
        let (t, _) = db
            .catalog_review(t, 1, |_, _| Access::Denied, |_| panic!("unexpected remote"))
            .unwrap();
        drop(db);
        let db = Store::open(&path).unwrap();
        let replay = db.feed_page(t, None, 120).unwrap();
        let row = &replay["rows"][0];
        assert_eq!(row["name"], "fixture.mp4");
        assert_eq!(row["catalog"]["remote"], "denied");
        assert_eq!(row["catalog"]["local"], "available");
        assert_eq!(replay["next"], 3);
        let (deleted, _) = db
            .catalog_review(t, 1, |_, _| Access::Granted, |_| Finding::ConfirmedDeleted)
            .unwrap();
        assert_eq!(
            db.feed_page(deleted, None, 120).unwrap()["rows"][0]["catalog"]["remote"],
            "deleted"
        );
        assert!(db.feed_page(t, None, 120).is_err());
        assert_eq!(db.task_count(1).unwrap(), 0);
        println!(
            "FIXTURE A4 forged metadata rollback=0; restart denied=1 deleted=1; stale rejected; downloads=0"
        );
    }
}
