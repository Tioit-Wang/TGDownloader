use super::*;
use rusqlite::params;

// Connection-local, one row per active session. Rollbacks undo counter changes too.
const CLEAR: &str = "DROP TRIGGER IF EXISTS temp.bot_count; DROP TABLE IF EXISTS temp.bot_totals;";
pub(super) fn start(db: &Store, owner: i64, root: String) -> Result<()> {
    db.call(move |conn| {
        let tx=conn.transaction()?;
        tx.execute_batch(CLEAR)?;
        tx.execute_batch("CREATE TEMP TABLE bot_totals(owner INTEGER,root TEXT,done INTEGER,failed INTEGER,quota INTEGER,disk INTEGER);
        CREATE TEMP TRIGGER bot_count AFTER UPDATE OF state ON main.tasks
        WHEN NEW.state<>OLD.state AND NEW.state IN ('completed','failed','paused') BEGIN
          UPDATE bot_totals SET done=done+(NEW.state='completed'), failed=failed+(NEW.state='failed'),
          quota=quota+(NEW.state='paused' AND coalesce(NEW.reason,'') LIKE '%额度%'),
          disk=disk+(NEW.state='paused' AND (coalesce(NEW.reason,'') LIKE '%磁盘空间不足%' OR coalesce(NEW.reason,'') LIKE '%目录失效%'))
          WHERE owner=NEW.account AND root=NEW.root;
        END;")?;
        tx.execute("INSERT INTO bot_totals VALUES(?,?,0,0,0,0)",params![owner,root])?;
        tx.commit()?;Ok(())
    }).map_err(|_|"启动通知失败")
}
pub(super) fn clear(db: &Store) -> Result<()> {
    db.call(|conn| {
        conn.execute_batch(CLEAR)?;
        Ok(())
    })
    .map_err(|_| "清理通知失败")
}
fn pending(db: &Store) -> Result<[i64; 4]> {
    db.call(|conn| {
        Ok(conn.query_row(
            "SELECT done,failed,quota,disk FROM temp.bot_totals",
            [],
            |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?]),
        )?)
    })
    .map_err(|_| "读取通知失败")
}
fn acknowledge(db: &Store, counts: [i64; 4]) -> Result<()> {
    db.call(move |conn| {
        conn.execute(
            "UPDATE temp.bot_totals SET done=done-?,failed=failed-?,quota=quota-?,disk=disk-?",
            counts,
        )?;
        Ok(())
    })
    .map_err(|_| "确认通知失败")
}
pub(super) async fn flush(
    bot: &Bot,
    db: &Store,
    owner: i64,
) -> std::result::Result<(), teloxide::RequestError> {
    let Ok(counts) = pending(db) else {
        return Ok(());
    };
    if counts == [0; 4] {
        return Ok(());
    }
    let text = ["下载完成", "下载失败", "额度暂停", "空间或目录异常暂停"]
        .into_iter()
        .zip(counts)
        .filter(|(_, n)| *n > 0)
        .map(|(label, n)| format!("{label} {n} 项"))
        .collect::<Vec<_>>()
        .join("\n");
    measured(bot.send_message(ChatId(owner), text)).await?;
    let _ = acknowledge(db, counts);
    Ok(())
}
pub(super) async fn deliver(bot: Bot, db: Arc<Store>, owner: i64) {
    let mut attempt = 0;
    let mut wait = 5;
    loop {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = match flush(&bot, &db, owner).await {
            Ok(()) => {
                attempt = 0;
                5
            }
            Err(e) => delay(&e, &mut attempt),
        };
    }
}
