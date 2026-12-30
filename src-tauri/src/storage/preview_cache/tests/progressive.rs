use super::*;
use serde_json::{Value, json};
const PART: usize = 131072;
fn request(width: usize) -> Value {
    json!({"method":"media_cover","peer":"-1","message_id":2,"media_id":"photo:3","size":400000,"photo":{"mode":"hd","width":width,"height":300,"dpr":1,"fullKiB":96,"prefix":"untrusted"}})
}
fn run(c: &Cache, req: Value, fetch: impl FnOnce(Value) -> Result<Value>) -> Result<Value> {
    photo_preview(
        &c.db,
        c.base.clone(),
        1,
        c.download.to_str().unwrap(),
        "-1",
        req,
        None,
        || true,
        fetch,
    )
    .map(|rendering| rendering.value)
}
fn raw(n: usize) -> Vec<u8> {
    let mut jpeg = vec![];
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode(&[8, 31, 234], 1, 1, image::ExtendedColorType::Rgb8)
        .unwrap();
    jpeg.truncate(jpeg.len() - 2);
    jpeg.resize(n, 7);
    jpeg
}
fn reply(n: usize) -> Value {
    let data = raw(n);
    let end = data.iter().rposition(|b| *b != 7).unwrap() + 1;
    let mut jpeg = data[..end].to_vec();
    jpeg.extend([255, 217]);
    image::load_from_memory(&jpeg).unwrap();
    json!({"tier":"progressive","thumb":"y","end":end,"declared":400000,"data":STANDARD.encode(jpeg),"prefix":STANDARD.encode(data)})
}
fn clear(c: &Cache) {
    let scope = Scope {
        peer: Some("-1".into()),
        categories: vec!["photo".into()],
    };
    let plan = c.cleanup(scope.clone(), None).unwrap();
    c.cleanup(scope, Some(plan.token)).unwrap();
}
#[test]
fn persistent_ranges_management_and_receipts() {
    let (tmp, c) = sandbox();
    let first = run(&c, request(100), |req| {
        assert!(req["photo"].get("prefix").is_none());
        Ok(reply(PART))
    })
    .unwrap();
    assert!(first.get("prefix").is_none());
    drop(c);
    let c = reopen(tmp.path());
    assert_eq!(
        run(&c, request(100), |_| panic!("warm fetch")).unwrap(),
        first
    );
    c.migrate(tmp.path()).unwrap();
    let second = run(&c, request(200), |req| {
        assert_eq!(req["photo"]["prefix"], STANDARD.encode(raw(PART)));
        Ok(reply(2 * PART))
    })
    .unwrap();
    assert_eq!(second, first);
    let usage = c.usage().unwrap();
    let row = usage
        .rows
        .iter()
        .find(|r| r.peer == "-1" && r.category == "photo")
        .unwrap();
    assert_eq!(row.count, 4);
    assert_eq!(
        row.bytes,
        3 * PART as u64
            + STANDARD
                .decode(first["data"].as_str().unwrap())
                .unwrap()
                .len() as u64
    );
    clear(&c);
    assert!(c.usage().unwrap().rows.is_empty());
    assert_eq!(
        c.query(|db, _| Ok(
            db.query_row("SELECT count(*) FROM receipts", [], |r| r.get::<_, i64>(0))?
        ))
        .unwrap(),
        0
    );
    assert_eq!(
        run(&c, request(100), |r| {
            assert!(r["photo"].get("prefix").is_none());
            Err("cold")
        }),
        Err("cold")
    );
}
#[test]
fn reject_short_conflicting_corrupt_or_foreign() {
    let (_tmp, c) = sandbox();
    let first = run(&c, request(100), |_| Ok(reply(2 * PART))).unwrap();
    let mut wrong = reply(2 * PART);
    wrong["thumb"] = json!("x");
    let mut conflict = reply(2 * PART);
    let mut altered = raw(2 * PART);
    altered[PART - 1] = 9;
    conflict["prefix"] = STANDARD.encode(altered).into();
    for bad in [reply(PART), reply(PART + 1), wrong, conflict] {
        assert_eq!(
            run(&c, request(200), |req| {
                assert_eq!(req["photo"]["prefix"], STANDARD.encode(raw(2 * PART)));
                Ok(bad)
            })
            .unwrap(),
            first
        );
        assert_eq!(c.usage().unwrap().rows[0].count, 2);
    }
    for (field, value) in [
        ("message_id", json!(3)),
        ("media_id", json!("photo:4")),
        ("size", json!(400001)),
    ] {
        let mut req = request(100);
        req[field] = value;
        assert_eq!(
            run(&c, req, |r| {
                assert!(r["photo"].get("prefix").is_none());
                Err("cold")
            }),
            Err("cold")
        );
    }
    let path = c
        .query(|db, _| {
            Ok(db.query_row(
                "SELECT filename FROM preview_blob WHERE bytes=262144",
                [],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    fs::write(c.root().unwrap().dir.join(path), vec![0; 2 * PART]).unwrap();
    assert_eq!(
        run(&c, request(300), |r| {
            assert!(r["photo"].get("prefix").is_none());
            Err("broken")
        })
        .unwrap(),
        first
    );
}
#[test]
fn concurrent_cold_single_fetch() {
    let (_tmp, c) = sandbox();
    let calls = AtomicUsize::new(0);
    let start = std::sync::Barrier::new(4);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                start.wait();
                let v = run(&c, request(100), |_| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(reply(PART))
                })
                .unwrap();
                assert!(v.get("prefix").is_none());
            });
        }
    });
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
#[test]
fn late_reply_after_clear_move_or_generation_change() {
    let (tmp, c) = sandbox();
    assert_eq!(
        run(&c, request(100), |_| {
            clear(&c);
            Ok(reply(PART))
        }),
        Err(STALE)
    );
    assert_eq!(
        run(&c, request(100), |_| {
            c.migrate(tmp.path())?;
            Ok(reply(PART))
        }),
        Err(STALE)
    );
    assert!(c.usage().unwrap().rows.is_empty());
    run(&c, request(100), |_| Ok(reply(PART))).unwrap();
    assert_eq!(
        run(&c, request(200), |_| {
            c.query(|db, _| {
                db.execute("UPDATE login_generation SET generation=generation+1", [])?;
                Ok(())
            })?;
            Ok(reply(2 * PART))
        }),
        Err(STALE)
    );
    assert_eq!(
        run(&c, request(100), |r| {
            assert!(r["photo"].get("prefix").is_none());
            Err("cold")
        }),
        Err("cold")
    );
}

#[test]
fn stale_while_staging_and_second_insert_fault_publish_neither() {
    let (_tmp, c) = sandbox();
    let dir = c.root().unwrap().dir;
    let empty = || fs::read_dir(&dir).unwrap().next().is_none();
    assert_eq!(
        photo_preview(
            &c.db,
            c.base.clone(),
            1,
            c.download.to_str().unwrap(),
            "-1",
            request(100),
            None,
            empty,
            |_| Ok(reply(PART))
        ),
        Err(STALE)
    );
    assert!(empty());
    c.query(|db,_| {
        db.execute_batch("CREATE TRIGGER deny_render BEFORE INSERT ON preview_ref WHEN NEW.variant LIKE '%Render%' BEGIN SELECT RAISE(ABORT,'synthetic'); END;")?;
        Ok(())
    }).unwrap();
    assert!(run(&c, request(100), |_| Ok(reply(PART))).is_err());
    assert!(empty());
    assert_eq!(
        c.query(
            |db, _| Ok(db.query_row("SELECT count(*) FROM preview_ref", [], |r| r
                .get::<_, i64>(0))?)
        )
        .unwrap(),
        0
    );
}

#[test]
fn plain_render_and_bad_jpeg() {
    let (_tmp, c) = sandbox();
    let mut data = reply(PART)["data"].clone();
    let get = |width| {
        run(&c, request(width), |_| {
            let len = STANDARD.decode(data.as_str().unwrap()).unwrap().len();
            Ok(json!({"data":data,"tier":"independent","thumb":"m","declared":len,"end":len}))
        })
    };
    let original = get(100).unwrap();
    assert_eq!(run(&c, request(100), |_| panic!("warm")).unwrap(), original);
    data = STANDARD.encode([255, 216, 255, 0, 255, 217]).into();
    let bad = run(&c, request(200), |_| {
        Ok(json!({"data":data,"tier":"independent","thumb":"m","declared":6,"end":6}))
    })
    .unwrap();
    assert_eq!(bad, original);
    assert_eq!(c.usage().unwrap().rows[0].count, 1);
}
