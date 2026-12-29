#[cfg(any(windows, test))]
use crate::storage::Result;
use crate::storage::Store;
use std::sync::Arc;
#[cfg(windows)]
use std::time::Duration;
#[cfg(windows)]
use windows::{
    Data::Xml::Dom::XmlDocument,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    core::HSTRING,
};

// One row per queue connection, independent of Bot enable/disable. Changes roll back with tasks.
#[cfg(any(windows, test))]
fn install(db: &Store, owner: i64) -> Result<()> {
    db.call(move|conn|{
 let tx=conn.transaction()?;
 tx.execute_batch("CREATE TEMP TABLE desktop_counts(owner INTEGER PRIMARY KEY,done INTEGER,failed INTEGER,quota INTEGER,disk INTEGER);
 CREATE TEMP TRIGGER desktop_change AFTER UPDATE OF state ON main.tasks
 WHEN NEW.state<>OLD.state AND NEW.state IN ('completed','failed','paused') BEGIN
 UPDATE desktop_counts SET done=done+(NEW.state='completed'),failed=failed+(NEW.state='failed'),
 quota=quota+(NEW.state='paused' AND coalesce(NEW.reason,'') LIKE '%额度%'),
 disk=disk+(NEW.state='paused' AND (coalesce(NEW.reason,'') LIKE '%磁盘空间不足%' OR coalesce(NEW.reason,'') LIKE '%目录失效%')) WHERE owner=NEW.account;
 END;")?;
 tx.execute("INSERT INTO desktop_counts VALUES(?,0,0,0,0)",[owner])?;
 tx.commit()?;Ok(())
 })
}
#[cfg(any(windows, test))]
fn drain(db: &Store) -> Result<Option<String>> {
    db.call(|conn| {
        let counts: [i64; 4] = conn.query_row(
            "SELECT done,failed,quota,disk FROM temp.desktop_counts",
            [],
            |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?]),
        )?;
        if counts == [0; 4] {
            return Ok(None);
        }
        conn.execute(
            "UPDATE desktop_counts SET done=0,failed=0,quota=0,disk=0",
            [],
        )?;
        Ok(Some(
            ["完成", "失败", "额度暂停", "空间或目录异常暂停"]
                .into_iter()
                .zip(counts)
                .filter(|(_, n)| *n > 0)
                .map(|(label, n)| format!("{label} {n} 项"))
                .collect::<Vec<_>>()
                .join(" · "),
        ))
    })
}
// Only fixed labels and integer counts from drain() are inserted into XML.
#[cfg(windows)]
fn show(id: &str, summary: &str) -> windows::core::Result<()> {
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(format!(r#"<toast><visual><binding template="ToastGeneric"><text>TG Downloader</text><text>{summary}</text></binding></visual><audio silent="true"/></toast>"#)))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    toast.SetTag(&HSTRING::from("queue"))?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(id))?.Show(&toast)
}
// Do not install queue triggers or spawn a worker without a native toast backend.
#[cfg(not(windows))]
pub(crate) fn start(_db: &Arc<Store>, _owner: i64, _id: String) {}
#[cfg(windows)]
pub(crate) fn start(db: &Arc<Store>, owner: i64, id: String) {
    if install(db, owner).is_err() {
        eprintln!("桌面通知初始化失败");
        return;
    }
    let weak = Arc::downgrade(db);
    if std::thread::Builder::new()
        .name("desktop-notices".into())
        .spawn(move || {
            // This dedicated thread owns the WinRT apartment for its lifetime.
            if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                eprintln!("系统通知不可用");
                return;
            }
            loop {
                std::thread::sleep(Duration::from_secs(10));
                let Some(db) = weak.upgrade() else { break };
                if let Ok(Some(text)) = drain(&db)
                    && show(&id, &text).is_err()
                {
                    eprintln!("系统未接受下载通知");
                }
            }
            unsafe { RoUninitialize() };
        })
        .is_err()
    {
        eprintln!("无法启动桌面通知线程");
    }
}
#[test]
fn committed_changes_only() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Store::open(&tmp.path().join("db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    install(&db, 42).unwrap();
    let rows=(1..=5).map(|id|serde_json::json!({"peer":"-10","message_id":id,"media_id":format!("photo:{id}"),"size":3,"path":format!("-10/private_{id}.jpg")})).collect();
    db.enqueue(42, "root".into(), rows).unwrap();
    db.call(|c| {
        let tx = c.transaction()?;
        tx.execute("UPDATE tasks SET state='failed'", [])?;
        tx.rollback()?;
        Ok(())
    })
    .unwrap();
    assert!(drain(&db).unwrap().is_none());
    use crate::storage::queue::Stop;
    let claim = || db.claim_next(42, "root".into()).unwrap().unwrap();
    let receipt =
        serde_json::json!({"file":"private","bytes":3,"sha256":"a".repeat(64),"reused":0,"ms":2});
    assert!(db.complete_job(claim(), receipt).unwrap());
    for stop in [
        Stop::Failed("private".into()),
        Stop::Paused("额度不足".into()),
        Stop::Paused("目录失效".into()),
        Stop::Paused("用户暂停".into()),
    ] {
        assert!(db.stop_job(claim(), stop).unwrap());
    }
    assert_eq!(
        drain(&db).unwrap().unwrap(),
        "完成 1 项 · 失败 1 项 · 额度暂停 1 项 · 空间或目录异常暂停 1 项"
    );
    assert!(drain(&db).unwrap().is_none());
}
#[cfg(windows)]
#[test]
#[ignore = "sends one silent Windows test notification"]
fn native_toast() {
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.unwrap();
    let sent = show("app.tgdownloader.desktop", "系统通知测试 · 未执行下载");
    unsafe { RoUninitialize() };
    sent.unwrap();
    println!("PASS Windows accepted silent test toast");
}
