use super::*;
use sha2::{Digest, Sha256};
use std::{fs, io::Read};

fn fixture() -> (tempfile::TempDir, Store, Ticket) {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(&dir.path().join("catalog.db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, dir.path()).unwrap();
    let t = db.catalog_ticket(1, -10).unwrap();
    (dir, db, t)
}
fn key(n: i32) -> Key {
    Key {
        message: n,
        item: 0,
    }
}
fn page(lo: i32, hi: i32, cursor: Option<i32>) -> Page {
    Page {
        account: 1,
        peer: -10,
        scanned: Span { lo, hi },
        cursor,
        resources: (lo..=hi)
            .map(|n| Resource {
                key: key(n),
                published: 42,
                kind: Kind::Audio,
                title: format!("fixture-{n}"),
                origin: "fixture".into(),
                version: "v1".into(),
                sources: vec![Source {
                    source: "pcm".into(),
                    quality: "8k".into(),
                }],
            })
            .collect(),
    }
}
fn check(
    db: &Store,
    t: Ticket,
    ranges: &[(i32, i32)],
    gaps: &[(i32, i32)],
    next: Option<i32>,
    rows: i64,
) {
    let p = db.catalog_progress(t).unwrap();
    println!("T2 A1 rev={} {p:?}", t.revision);
    let spans = |values: &[(i32, i32)]| {
        values
            .iter()
            .map(|&(lo, hi)| Span { lo, hi })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        p,
        Progress {
            covered: spans(ranges),
            gaps: spans(gaps),
            next,
            rows
        }
    );
}
fn list(db: &Store, t: Ticket) -> Vec<Card> {
    db.catalog_list(t, None, None, 100).unwrap()
}
#[test]
fn durable_feed_same_date_pages_after_restart() {
    let (dir, db, t) = fixture();
    let t = db.catalog_commit(t, page(1, 241, None)).unwrap();
    let first = db.feed_page(t, None, 120).unwrap();
    assert_eq!(first["anchor"]["key"]["message"], 122);
    drop(db);
    let db = Store::open(&dir.path().join("catalog.db")).unwrap();
    let second = db
        .feed_page(
            t,
            Some(serde_json::from_value(first["anchor"].clone()).unwrap()),
            120,
        )
        .unwrap();
    assert_eq!(second["anchor"]["key"]["message"], 2);
    let last = db
        .feed_page(
            t,
            Some(serde_json::from_value(second["anchor"].clone()).unwrap()),
            120,
        )
        .unwrap();
    assert!(last["anchor"].is_null());
    let ids = [first, second, last]
        .iter()
        .flat_map(|p| p["rows"].as_array().unwrap())
        .map(|r| r["message_id"].as_i64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, (1..=241).rev().collect::<Vec<_>>());
    assert_eq!(db.task_count(1).unwrap(), 0);
    println!("FIXTURE A7 same-date 120+120+1 descending unique=241; restart anchored; tasks=0");
}

#[test]
fn gap_restart_replay_and_rollback() {
    let (dir, db, t) = fixture();
    let t = db.catalog_commit(t, page(1, 2, None)).unwrap();
    check(&db, t, &[(1, 2)], &[], None, 2);
    let t = db.catalog_commit(t, page(7, 8, None)).unwrap();
    check(&db, t, &[(7, 8), (1, 2)], &[(3, 6)], Some(6), 4);
    let partial = db.catalog_commit(t, page(5, 6, Some(6))).unwrap();
    check(&db, partial, &[(5, 8), (1, 2)], &[(3, 4)], Some(4), 6);
    drop(db);
    let db = Store::open(&dir.path().join("catalog.db")).unwrap();
    let current = db.catalog_ticket(1, -10).unwrap();
    assert_eq!(partial, current);
    assert_eq!(list(&db, current).last().unwrap().key, key(1));
    assert!(matches!(
        db.catalog_commit(t, page(5, 6, Some(6))),
        Err(Error::StalePage)
    ));
    check(&db, current, &[(5, 8), (1, 2)], &[(3, 4)], Some(4), 6);
    db.call(|db|{db.execute_batch("CREATE TEMP TRIGGER inject BEFORE UPDATE OF revision ON catalog_groups BEGIN SELECT RAISE(ABORT,'injected'); END;")?;Ok(())}).unwrap();
    assert!(matches!(
        db.catalog_commit(current, page(3, 4, Some(4))),
        Err(Error::Sql(_))
    ));
    check(&db, current, &[(5, 8), (1, 2)], &[(3, 4)], Some(4), 6);
    db.call(|db| {
        db.execute_batch("DROP TRIGGER inject")?;
        Ok(())
    })
    .unwrap();
    let t = db.catalog_commit(current, page(3, 4, Some(4))).unwrap();
    check(&db, t, &[(1, 8)], &[], None, 8);
    let t = db.catalog_commit(t, page(7, 8, None)).unwrap();
    check(&db, t, &[(1, 8)], &[], None, 8);
}
#[test]
fn isolation_validation_empty_window_and_cancel() {
    let (dir, db, t) = fixture();
    let mut bad = page(1, 2, None);
    bad.account = 2;
    assert!(matches!(
        db.catalog_commit(t, bad),
        Err(Error::WrongAccount)
    ));
    let mut bad = page(1, 2, None);
    bad.peer = -11;
    assert!(matches!(db.catalog_commit(t, bad), Err(Error::StalePage)));
    let mut bad = page(1, 2, None);
    bad.resources[1].key = key(3);
    assert!(matches!(db.catalog_commit(t, bad), Err(Error::StalePage)));
    check(&db, t, &[], &[], None, 0);
    let t = db.catalog_commit(t, page(8, 9, None)).unwrap();
    assert!(matches!(
        db.catalog_commit(t, page(5, 6, Some(6))),
        Err(Error::StalePage)
    ));
    let mut empty = page(6, 7, Some(7));
    empty.resources.clear();
    let t = db.catalog_commit(t, empty).unwrap();
    check(&db, t, &[(6, 9)], &[], Some(5), 2);
    db.register(2, "b".repeat(64)).unwrap();
    db.catalog_select_root(2, dir.path()).unwrap();
    assert!(list(&db, db.catalog_ticket(2, -10).unwrap()).is_empty());
    assert!(list(&db, db.catalog_ticket(1, -11).unwrap()).is_empty());
    db.catalog_cancel(1, -10).unwrap();
    assert!(matches!(
        db.catalog_commit(t, page(4, 5, Some(5))),
        Err(Error::StalePage)
    ));
    db.call(|db| {
        db.execute("INSERT INTO signed_out VALUES(1,0)", [])?;
        Ok(())
    })
    .unwrap();
    assert!(matches!(
        db.catalog_ticket(1, -10),
        Err(Error::WrongAccount)
    ));
}
fn file() -> FileKey {
    FileKey {
        key: key(1),
        version: "v1".into(),
        source: "pcm".into(),
    }
}
fn digest(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn audio() -> Vec<u8> {
    // 250 ms of 8-bit silent PCM (no music, no input files).
    let mut b = b"RIFF".to_vec();
    b.extend(2036u32.to_le_bytes());
    b.extend(b"WAVEfmt ");
    b.extend(16u32.to_le_bytes());
    b.extend([1, 0, 1, 0]);
    b.extend(8000u32.to_le_bytes());
    b.extend(8000u32.to_le_bytes());
    b.extend([1, 0, 8, 0]);
    b.extend(b"data");
    b.extend(2000u32.to_le_bytes());
    b.resize(2044, 128);
    b
}
fn download(dir: &Path, db: &Store, t: Ticket) {
    let data = audio();
    fs::write(dir.join("sample.wav"), &data).unwrap();
    db.catalog_attach(t, file(), "sample.wav".into(), digest(&data))
        .unwrap();
}
fn play(db: &Store, t: Ticket) {
    let mut f = db.catalog_open_local(t, file()).unwrap().unwrap();
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, audio());
    #[cfg(windows)]
    {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child=Command::new("powershell.exe").args(["-NoLogo","-NoProfile","-NonInteractive","-Command",r#"$ErrorActionPreference='Stop'; $b=New-Object System.IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($b); $b.Position=0; $p=New-Object System.Media.SoundPlayer; $p.Stream=$b; $p.Load(); $s=[Diagnostics.Stopwatch]::StartNew(); $p.PlaySync(); $s.Stop(); Write-Output $s.ElapsedMilliseconds; if ($s.ElapsedMilliseconds -lt 180) { exit 2 }"#]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(&bytes).unwrap();
        let out = child.wait_with_output().unwrap();
        println!(
            "T2 A2 Windows SoundPlayer.PlaySync exit={} elapsed_ms={}",
            out.status,
            String::from_utf8_lossy(&out.stdout).trim()
        );
        assert!(out.status.success());
    }
}
#[test]
fn remote_matrix_real_local_playback() {
    let (dir, db, t) = fixture();
    let mut t = db.catalog_commit(t, page(1, 2, None)).unwrap();
    download(dir.path(), &db, t);
    for (access, expected) in [
        (Access::Unknown, Remote::Unknown),
        (Access::Denied, Remote::Denied),
    ] {
        (t, _) = db
            .catalog_review(t, 2, |_, _| access, |_| panic!("permission bypass"))
            .unwrap();
        let rows = list(&db, t);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.remote == expected));
        println!("T2 A2 {expected:?} visible=2 probes=0");
    }
    for (finding, expected) in [
        (Finding::Present, Remote::Normal),
        (Finding::Replaced, Remote::Replaced),
        (Finding::Unknown, Remote::Unknown),
    ] {
        (t, _) = db
            .catalog_review(t, 2, |_, _| Access::Granted, |_| finding)
            .unwrap();
        let rows = list(&db, t);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.remote == expected));
        println!("T2 A2 {expected:?} visible=2");
    }
    (t, _) = db
        .catalog_review(t, 2, |_, _| Access::Granted, |_| Finding::ConfirmedDeleted)
        .unwrap();
    let rows = list(&db, t);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].key, key(1));
    assert_eq!(rows[0].remote, Remote::Deleted);
    assert_eq!(rows[0].local, Local::Available);
    println!("T2 A2 deleted visible=1 downloaded=1");
    play(&db, t);
    fs::remove_file(dir.path().join("sample.wav")).unwrap();
    assert!(db.catalog_open_local(t, file()).unwrap().is_none());
    assert_eq!(list(&db, t)[0].local, Local::Missing);
    assert_eq!(list(&db, t)[0].remote, Remote::Deleted);
}
#[test]
fn directory_epoch_late_page_same_name_and_corruption() {
    let (a, db, t) = fixture();
    let b = tempfile::tempdir().unwrap();
    let t = db.catalog_commit(t, page(1, 1, None)).unwrap();
    download(a.path(), &db, t);
    fs::write(b.path().join("sample.wav"), b"different").unwrap();
    db.catalog_select_root(1, b.path()).unwrap();
    let b_ticket = db.catalog_ticket(1, -10).unwrap();
    assert_eq!(list(&db, b_ticket)[0].local, Local::OtherDirectory);
    assert!(matches!(
        db.catalog_commit(t, page(2, 2, None)),
        Err(Error::StalePage)
    ));
    assert!(db.catalog_open_local(t, file()).is_err());
    assert!(db.catalog_open_local(b_ticket, file()).is_err());
    assert!(
        db.catalog_attach(b_ticket, file(), "sample.wav".into(), digest(&audio()))
            .is_err()
    );
    db.catalog_select_root(1, a.path()).unwrap();
    let current = db.catalog_ticket(1, -10).unwrap();
    assert!(db.catalog_open_local(t, file()).is_err());
    assert!(db.catalog_open_local(current, file()).unwrap().is_some());
    let mut changed = audio();
    changed[100] = 0;
    fs::write(a.path().join("sample.wav"), &changed).unwrap();
    assert!(db.catalog_open_local(current, file()).unwrap().is_none());
    assert_eq!(list(&db, current)[0].local, Local::Missing);
    assert_eq!(list(&db, current).len(), 1);
    println!("T2 A3 A-B-A stale rejected, wrong digest rejected, same-length corruption missing");
}
#[test]
fn keyset_versions_and_bounded_review() {
    let (dir, db, t) = fixture();
    let mut p = page(1, 2, None);
    let mut extra = p.resources[0].clone();
    extra.key.item = 1;
    extra.kind = Kind::Video;
    p.resources.push(extra);
    let t = db.catalog_commit(t, p.clone()).unwrap();
    download(dir.path(), &db, t);
    assert_eq!(
        db.catalog_list(t, Some(Kind::Video), None, 10)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        db.catalog_list(
            t,
            None,
            Some(Anchor {
                published: 42,
                key: key(2)
            }),
            1
        )
        .unwrap()[0]
            .key
            .item,
        1
    );
    p.resources[0].title = "edit".into();
    p.resources[0].sources.push(Source {
        source: "alt".into(),
        quality: "hi".into(),
    });
    let t = db.catalog_commit(t, p.clone()).unwrap();
    assert_eq!(list(&db, t)[2].versions, 1);
    assert_eq!(db.catalog_variants(t, key(1)).unwrap().len(), 2);
    p.resources[0].version = "v2".into();
    let t = db.catalog_commit(t, p).unwrap();
    let cards = list(&db, t);
    assert_eq!(cards.len(), 3);
    assert_eq!(cards[2].versions, 2);
    assert_eq!(cards[2].remote, Remote::Replaced);
    assert_eq!(cards[2].local, Local::None);
    assert!(db.catalog_open_local(t, file()).unwrap().is_some());
    let before = db.catalog_progress(t).unwrap();
    let mut seen = Vec::new();
    let (t, n) = db
        .catalog_review(
            t,
            1,
            |_, _| Access::Granted,
            |k| {
                seen.push(k);
                Finding::Present
            },
        )
        .unwrap();
    assert_eq!(n, 1);
    drop(db);
    let db = Store::open(&dir.path().join("catalog.db")).unwrap();
    let (t, n) = db
        .catalog_review(
            t,
            2,
            |_, _| Access::Granted,
            |k| {
                seen.push(k);
                Finding::Present
            },
        )
        .unwrap();
    assert_eq!(n, 2);
    assert_eq!(
        seen.into_iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        3
    );
    assert_eq!(before, db.catalog_progress(t).unwrap());
}

#[test]
fn concurrent_pages_and_interrupted_review_are_fenced() {
    let (_dir, db, t) = fixture();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let submit = || {
            barrier.wait();
            db.catalog_commit(t, page(1, 2, None))
        };
        let first = scope.spawn(submit);
        let second = submit();
        assert!(matches!(
            (first.join().unwrap(), second),
            (Ok(_), Err(Error::StalePage)) | (Err(Error::StalePage), Ok(_))
        ));
    });
    let t = db.catalog_ticket(1, -10).unwrap();
    check(&db, t, &[(1, 2)], &[], None, 2);
    let result = db.catalog_review(
        t,
        1,
        |_, _| Access::Granted,
        |_| {
            db.catalog_cancel(1, -10).unwrap();
            Finding::ConfirmedDeleted
        },
    );
    assert!(matches!(result, Err(Error::StalePage)));
    let t = db.catalog_ticket(1, -10).unwrap();
    assert!(list(&db, t).iter().all(|r| r.remote == Remote::Normal));
    assert_eq!(list(&db, t).len(), 2);
}
