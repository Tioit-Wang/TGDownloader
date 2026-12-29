use super::{Result, Store};
use std::collections::HashSet;

impl Store {
    pub(crate) fn favorites(&self, user: i64) -> Result<HashSet<String>> {
        self.call(move |db| {
            let mut query = db.prepare("SELECT peer FROM group_favorites WHERE account=?")?;
            Ok(query
                .query_map([user], |row| Ok(row.get::<_, i64>(0)?.to_string()))?
                .collect::<rusqlite::Result<_>>()?)
        })
    }
    fn set_favorite(&self, user: i64, peer: i64, enabled: bool) -> Result<()> {
        self.call(move |db| {
            let sql=if enabled {"INSERT INTO group_favorites(account,peer) VALUES(?,?) ON CONFLICT(account,peer) DO NOTHING"} else {"DELETE FROM group_favorites WHERE account=? AND peer=?"};
            db.execute(sql,[user,peer])?;
            Ok(())
        })
    }
}

#[cfg(windows)]
#[tauri::command]
pub async fn favorite_group(
    app: tauri::AppHandle,
    account: String,
    peer: String,
    enabled: bool,
) -> std::result::Result<(), &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = peer
            .parse::<i64>()
            .ok()
            .filter(|v| *v < 0 && v.to_string() == peer)
            .ok_or("会话 ID 无效")?;
        let path = crate::workspace::data_dir(&app)?.join("tasks.db");
        let db = Store::open(&path).map_err(|_| "数据库不可用")?;
        let (owner, _) = db.owner().map_err(|_| "账号不明确")?.ok_or("请先登录")?;
        if account != owner.to_string() {
            return Err("账号已变更，请刷新");
        }
        db.set_favorite(owner as i64, id, enabled)
            .map_err(|_| "收藏保存失败")
    })
    .await
    .map_err(|_| "收藏线程异常")?
}

#[test]
fn account_scoped_idempotent_and_durable() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("tasks.db");
    let db = Store::open(&path).unwrap();
    for id in [1, 2] {
        db.register(id, id.to_string().repeat(64)).unwrap();
    }
    for _ in 0..2 {
        db.set_favorite(1, -1001234567890, true).unwrap();
    }
    assert!(db.set_favorite(1, 1, true).is_err());
    assert!(db.set_favorite(3, -1, true).is_err());
    assert!(db.favorites(2).unwrap().is_empty());
    db.set_favorite(2, -1001234567890, true).unwrap();
    drop(db);
    let db = Store::open(&path).unwrap();
    assert_eq!(
        db.favorites(1).unwrap(),
        HashSet::from(["-1001234567890".into()])
    );
    for _ in 0..2 {
        db.set_favorite(1, -1001234567890, false).unwrap();
    }
    assert!(db.favorites(1).unwrap().is_empty());
    assert_eq!(db.favorites(2).unwrap().len(), 1);
    assert_eq!(db.task_count(1).unwrap(), 0);
}
