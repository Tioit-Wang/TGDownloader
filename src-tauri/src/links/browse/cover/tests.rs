use super::*;
use std::sync::{
    Barrier,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

fn request(width: u64, version: &str) -> Value {
    let choice: Choice = serde_json::from_value(json!({
        "message_id":2,"media_id":"photo:3","size":400000,
        "identity":{"item":0,"version":version},
        "photo":{"mode":"hd","width":width,"height":180,"dpr":1.5,"fullKiB":96}
    }))
    .unwrap();
    choice.cover_request("-1").unwrap()
}
fn sandbox(run: impl FnOnce(Context<'_>)) {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(Store::open(&tmp.path().join("db")).unwrap());
    let root = tmp.path().join("media");
    std::fs::create_dir(&root).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.catalog_select_root(1, &root).unwrap();
    run(Context {
        db: &db,
        base: tmp.path().to_owned(),
        account: 1,
        root: root.to_str().unwrap(),
        peer: "-1",
        visit: None,
    });
}
fn response(n: usize) -> Value {
    let mut jpeg = vec![];
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode(&[5, 50, 220], 1, 1, image::ExtendedColorType::Rgb8)
        .unwrap();
    let end = jpeg.len() - 2;
    let mut raw = jpeg[..end].to_vec();
    raw.resize(n, 9);
    json!({"tier":"progressive","thumb":"y","declared":400000,"end":end,"prefix":STANDARD.encode(raw),"data":STANDARD.encode(jpeg),"fetchedBytes":131072})
}
#[test]
fn untrusted_fields_and_document_body_never_pass() {
    let mut choice = json!({"message_id":2,"media_id":"photo:3","size":98304});
    let parse = |v: Value| {
        serde_json::from_value::<Choice>(v)
            .map_err(|_| INVALID)?
            .cover_request("-1")
    };
    let defaults = parse(choice.clone()).unwrap();
    assert_eq!(defaults["photo"]["fullKiB"], 96);
    assert_eq!(defaults["photo"]["mode"], "hd");
    choice["photo"] = defaults["photo"].clone();
    for (key, value) in [
        ("prefix", json!("x")),
        ("width", json!(0)),
        ("dpr", json!(17)),
        ("fullKiB", json!(721)),
        ("mode", json!("other")),
    ] {
        let mut bad = choice.clone();
        bad["photo"][key] = value;
        assert!(parse(bad).is_err());
    }
    choice["media_id"] = json!("document:7");
    assert!(parse(choice.clone()).is_err());
    choice.as_object_mut().unwrap().remove("photo");
    let req = parse(choice).unwrap();
    assert_eq!(req["method"], "media_cover");
    assert!(req.get("photo").is_none());
    sandbox(|ctx| {
        assert!(
            ctx.render(
                req.clone(),
                || true,
                |_| Ok(json!({"data":"/9j/"})),
                |_| panic!()
            )
            .is_err()
        );
        let result = ctx
            .render(
                req,
                || true,
                |_| Ok(json!({"data":"/9j/","fetchedBytes":3})),
                |b| assert_eq!(b, 3),
            )
            .unwrap();
        assert_eq!(result, "/9j/");
    });
    println!(
        "FIXTURE T3a defaults HD 96; 5 invalid photo fields denied, document=thumbnail only, missing meter rejected"
    );
}
#[test]
fn single_flight_payload_meter_resume_fallback_and_version() {
    sandbox(|ctx| {
        let bytes = AtomicU64::new(0);
        let barrier = Barrier::new(4);
        let charge = |n| {
            bytes.fetch_add(n, Ordering::Relaxed);
        };
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    barrier.wait();
                    let image = ctx
                        .render(
                            request(200, "v1"),
                            || true,
                            |req| {
                                assert!(req.get("catalogIdentity").is_none());
                                assert!(req["photo"].get("prefix").is_none());
                                Ok(response(131072))
                            },
                            charge,
                        )
                        .unwrap();
                    assert_eq!(image, response(131072)["data"]);
                });
            }
        });
        assert_eq!(bytes.load(Ordering::Relaxed), 131072);
        let fail = ctx
            .render(request(300, "v1"), || true, |_| Err("offline"), charge)
            .unwrap();
        assert_eq!(fail["temporary"], response(131072)["data"]);
        assert!(fail.get("prefix").is_none());
        let second = ctx
            .render(
                request(300, "v1"),
                || true,
                |req| {
                    assert_eq!(req["photo"]["prefix"], response(131072)["prefix"]);
                    Ok(response(262144))
                },
                charge,
            )
            .unwrap();
        assert_eq!(second, response(262144)["data"]);
        assert_eq!(
            ctx.render(
                request(300, "v1"),
                || true,
                |_| panic!("warm fetch"),
                charge
            )
            .unwrap(),
            second
        );
        assert_eq!(bytes.load(Ordering::Relaxed), 262144);
        assert!(
            ctx.render(
                request(300, "v2"),
                || true,
                |req| {
                    assert!(req["photo"].get("prefix").is_none());
                    Err("offline")
                },
                charge
            )
            .is_err()
        );
        println!(
            "FIXTURE T3a four simultaneous cold=131072B; fallback temporary only; resume=131072B warm=0B version isolation=ok"
        );
    });
}
#[test]
fn revoked_response_charged_no_publish_and_low_space_is_display_only() {
    sandbox(|ctx| {
        let ok = AtomicBool::new(true);
        let mut charged = 0;
        assert!(
            ctx.render(
                request(200, "v1"),
                || ok.load(Ordering::Acquire),
                |_| {
                    ok.store(false, Ordering::Release);
                    Ok(response(131072))
                },
                |bytes| charged += bytes
            )
            .is_err()
        );
        assert_eq!(charged, 131072);
        ctx.db.volume_reserve(Some(8192)).unwrap();
        let result = ctx
            .render(
                request(200, "v1"),
                || true,
                |_| Ok(response(131072)),
                |bytes| charged += bytes,
            )
            .unwrap();
        assert_eq!(result["warning"], crate::storage::volume::LOW);
        assert_eq!(result["temporary"], response(131072)["data"]);
        assert_eq!(charged, 262144);
        let stored: i64 = ctx
            .db
            .call(|c| {
                Ok(c.query_row(
                    "SELECT (SELECT count(*) FROM preview_ref)+(SELECT count(*) FROM receipts)",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(stored, 0);
        println!(
            "FIXTURE T3a cancelled/low-space reads 131072B each; low space display+warning; preview refs and receipts=0"
        );
    });
}
