use super::*;
use crate::storage::catalog::{Kind, Page, Resource, Source, Span};
use image::{GrayImage, Luma};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;

struct Fixture {
    db: Store,
    dir: tempfile::TempDir,
}
const BODY: &[u8] = b"intro-A";
const HD: &[(&str, &str)] = &[("main", "1080p"), ("low", "480p"), ("unknown", "original")];

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(&dir.path().join("test.db")).unwrap();
        for (account, key) in [(1, "a"), (2, "b")] {
            db.register(account, key.repeat(64)).unwrap();
            db.catalog_select_root(account, dir.path()).unwrap();
        }
        Self { db, dir }
    }
    fn index(&self, account: i64, peer: i64, sources: &[(&str, &str)]) -> Origin {
        let ticket = self.db.catalog_ticket(account, peer).unwrap();
        let key = Key {
            message: 1,
            item: 0,
        };
        let version = sources[0].0.to_string();
        let ticket = self
            .db
            .catalog_commit(
                ticket,
                Page {
                    account,
                    peer,
                    cursor: None,
                    scanned: Span { lo: 1, hi: 1 },
                    resources: vec![Resource {
                        key,
                        published: 1,
                        kind: Kind::Video,
                        title: "fixture".into(),
                        origin: peer.to_string(),
                        version: version.clone(),
                        sources: sources
                            .iter()
                            .map(|&(source, quality)| Source {
                                source: source.into(),
                                quality: quality.into(),
                            })
                            .collect(),
                    }],
                },
            )
            .unwrap();
        Origin {
            ticket,
            file: FileKey {
                key,
                source: version.clone(),
                version,
            },
        }
    }
    fn finish(&self, origin: &Origin, name: &str) -> Indexed {
        self.finish_body(origin, name, BODY)
    }
    fn finish_body(&self, origin: &Origin, name: &str, data: &[u8]) -> Indexed {
        let root = self.dir.path().to_str().unwrap().to_owned();
        let path = self.dir.path().join(name);
        fs::write(&path, data).unwrap();
        let t = origin.ticket;
        let row = json!({"peer":t.peer.to_string(),"message_id":1,"media_id":origin.file.source,"size":data.len(),"path":name});
        assert_eq!(
            self.db
                .enqueue_legacy_fixture(t.account, root.clone(), vec![row])
                .unwrap(),
            1
        );
        let job = self.db.claim_next(t.account, root).unwrap().unwrap();
        let local_id = job.id;
        let digest = Sha256::digest(data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let receipt = json!({"file":path.canonicalize().unwrap(),"sha256":digest,"bytes":data.len(),"reused":0,"ms":1});
        assert!(self.db.complete_job(job, receipt).unwrap());
        Indexed {
            account: t.account,
            local_id,
            digest,
            preview: Preview::default(),
        }
    }
    fn check(&self, target: &Origin, features: Features) -> Vec<Decision> {
        let report = self
            .db
            .dedup(target.clone(), Intent::Automatic, features, &[])
            .unwrap();
        assert_eq!(report.target.ticket, target.ticket);
        report.matches
    }
}
fn body(bytes: &[u8]) -> Features {
    Features {
        bytes: Some(bytes.len() as u64),
        sha256: Some(Sha256::digest(bytes).into()),
        ..Default::default()
    }
}

#[test]
fn a1_digest_all_origins_same_account_only_reverify_disk() {
    let f = Fixture::new();
    let a = f.index(1, -10, HD);
    let first = f.finish(&a, "one.mp4");
    let b = f.index(1, -11, HD);
    let second = f.finish(&b, "two.mp4");
    f.finish(&f.index(2, -10, HD), "foreign.mp4");
    let target = f.index(1, -12, &[("different", "1080p")]);
    let check = || f.check(&target, body(BODY));
    let m = check();
    assert_eq!(m.len(), 2);
    for (hit, origin, id) in [(&m[0], a, first.local_id), (&m[1], b, second.local_id)] {
        assert_eq!(hit.candidate.ticket, origin.ticket);
        assert_eq!(hit.relation, Relation::Exact);
        assert_eq!(hit.local_id, Some(id));
        assert_eq!(hit.evidence, vec![Evidence::Digest, Evidence::Bytes]);
        assert!(hit.reusable);
    }
    let dir = f.dir.path();
    fs::rename(dir.join("one.mp4"), dir.join("moved.mp4")).unwrap();
    fs::write(dir.join("two.mp4"), b"intro-B").unwrap();
    assert!(check().iter().all(|d| !d.reusable
        && d.local_id.is_none()
        && d.conflicts.contains(&Conflict::Unavailable)));
    assert_eq!(fs::read(dir.join("moved.mp4")).unwrap(), BODY);
    fs::write(dir.join("two.mp4"), BODY).unwrap();
    assert!(check()[1].reusable);
    println!("FIXTURE A1 exact=2 foreign=0 moved+tampered reusable=0 repaired=1");
}

#[test]
fn a1_media_identity_conflicts_forgery_and_stale_root() {
    let f = Fixture::new();
    f.finish(&f.index(1, -10, HD), "one.mp4");
    let target = f.index(1, -11, HD);
    let m = f.check(&target, Features::default());
    assert_eq!(m[0].evidence, vec![Evidence::MediaId]);
    assert!(m[0].reusable);
    for (features, reason) in [
        (body(b"intro-B"), Conflict::Digest),
        (
            Features {
                bytes: Some(98),
                ..body(BODY)
            },
            Conflict::Bytes,
        ),
    ] {
        let m = f.check(&target, features);
        assert!(m[0].conflicts.contains(&reason) && !m[0].reusable);
    }
    f.db.call(|db| {
        db.execute("UPDATE receipts SET digest=lower(hex(zeroblob(32)))", [])?;
        Ok(())
    })
    .unwrap();
    assert!(f.check(&target, Features::default()).is_empty());
    f.db.catalog_select_root(1, f.dir.path()).unwrap();
    assert!(matches!(
        f.db.dedup(target, Intent::Automatic, Features::default(), &[]),
        Err(Error::StalePage)
    ));
}

#[test]
fn a2_cached_intro_black_common_missing_and_multiple_signals() {
    let f = Fixture::new();
    let mut existing = f.finish(&f.index(1, -10, HD), "one.mp4");
    let target = f.index(1, -15, &[("different", "1080p")]);
    let art = GrayImage::from_fn(9, 8, |x, y| Luma([((x + y) % 2 * 255) as u8]));
    let preview = Preview {
        duration_ms: Some(60000),
        dimensions: Some((1920, 1080)),
        cover: Cover::from_cache(&art, false),
    };
    existing.preview = preview;
    let compare = |p: Preview, i: Indexed| {
        let report =
            f.db.dedup(
                target.clone(),
                Intent::Automatic,
                Features {
                    preview: p,
                    ..body(b"intro-B")
                },
                &[i],
            )
            .unwrap();
        assert!(
            report
                .matches
                .iter()
                .all(|d| !d.reusable && d.relation != Relation::Exact)
        );
        report.matches
    };
    let m = compare(preview, existing.clone());
    assert_eq!(m[0].relation, Relation::Similar);
    assert!(m[0].conflicts.contains(&Conflict::Digest));
    for duration_ms in [None, Some(0), Some(79000)] {
        let m = compare(
            Preview {
                duration_ms,
                ..preview
            },
            existing.clone(),
        );
        assert_eq!(m[0].relation, Relation::CoverOnly);
        assert!(!m[0].evidence.contains(&Evidence::Duration));
    }
    assert_eq!(
        compare(
            Preview {
                dimensions: None,
                ..preview
            },
            existing.clone()
        )[0]
        .relation,
        Relation::CoverOnly
    );
    assert_eq!(
        compare(Preview::default(), existing.clone())[0].relation,
        Relation::Inconclusive
    );
    for cover in [
        Cover::from_cache(&GrayImage::new(20, 20), false),
        Cover::from_cache(&art, true),
    ] {
        let p = Preview { cover, ..preview };
        let m = compare(
            p,
            Indexed {
                preview: p,
                ..existing.clone()
            },
        );
        assert_eq!(m[0].relation, Relation::CoverOnly);
        assert!(m[0].conflicts.contains(&Conflict::WeakCover));
    }
    assert!(
        compare(
            preview,
            Indexed {
                account: 2,
                ..existing.clone()
            }
        )
        .is_empty()
    );
    assert_eq!(
        compare(
            preview,
            Indexed {
                digest: "0".repeat(64),
                ..existing
            }
        )[0]
        .relation,
        Relation::Inconclusive
    );
    println!(
        "FIXTURE A2 cached gray input only; common/black/missing=CoverOnly multi=Similar reuse=0"
    );
}

#[test]
fn a3_manual_automatic_and_replacement_keep_old_binding() {
    let f = Fixture::new();
    let mut target = f.index(1, -10, HD);
    let old = target.file.clone();
    let id = f.finish(&target, "old.mp4").local_id;
    target.file.source = "low".into();
    for (intent, reuse) in [
        (Intent::Automatic, true),
        (Intent::Explicit, false),
        (Intent::Automatic, true),
    ] {
        let report =
            f.db.dedup(target.clone(), intent, Features::default(), &[])
                .unwrap();
        let hit = &report.matches[0];
        assert_eq!(hit.relation, Relation::OtherQuality);
        assert_eq!(hit.reusable, reuse);
        assert_eq!(hit.conflicts.contains(&Conflict::ExplicitSource), !reuse);
        assert_eq!(report.target.file.source, "low");
    }
    target.file.source = "unknown".into();
    assert!(!f.check(&target, Features::default())[0].reusable);
    let mut new = f.index(1, -10, &[("new", "1080p"), ("main", "720p")]);
    new.file.source = "main".into();
    let m = f.check(&new, body(BODY));
    assert!(!m[0].reusable && m[0].conflicts.contains(&Conflict::Replacement));
    assert_eq!(f.db.catalog_local_id(new.ticket, new.file).unwrap(), None);
    assert_eq!(f.db.catalog_local_id(new.ticket, old).unwrap(), Some(id));
    assert_eq!(fs::read(f.dir.path().join("old.mp4")).unwrap(), BODY);
    println!(
        "FIXTURE A3 automatic=true explicit=false automatic=true replacement=false old=verified"
    );
}

#[test]
fn a3_lower_quality_does_not_block_upgrade() {
    let f = Fixture::new();
    let target = f.index(1, -10, HD);
    let mut low = target.clone();
    low.file.source = "low".into();
    f.finish(&low, "low.mp4");
    let m = f.check(&target, Features::default());
    assert_eq!(m[0].relation, Relation::OtherQuality);
    assert!(!m[0].reusable);
}

#[test]
fn a2_disputed_identity_and_repeated_artwork() {
    let f = Fixture::new();
    let mut a = f.finish(&f.index(1, -10, HD), "a.mp4");
    let mut b = f.finish_body(&f.index(1, -11, HD), "b.mp4", b"intro-B");
    let target = f.index(1, -12, HD);
    let m = f.check(&target, Features::default());
    assert_eq!(m.len(), 2);
    assert!(
        m.iter()
            .all(|d| !d.reusable && d.conflicts.contains(&Conflict::Digest))
    );
    assert_eq!(
        f.check(&target, body(BODY))
            .iter()
            .filter(|d| d.reusable)
            .count(),
        1
    );
    let preview = Preview {
        duration_ms: Some(25000),
        dimensions: Some((960, 540)),
        cover: Some(Cover {
            dhash: 0x3333333333333333,
            weak: false,
        }),
    };
    a.preview = preview;
    b.preview = preview;
    let other = f.index(1, -13, &[("unrelated", "540p")]);
    let report =
        f.db.dedup(
            other,
            Intent::Automatic,
            Features {
                preview,
                ..Default::default()
            },
            &[a, b],
        )
        .unwrap();
    assert_eq!(report.matches.len(), 2);
    assert!(
        report
            .matches
            .iter()
            .all(|d| d.relation == Relation::CoverOnly
                && d.conflicts.contains(&Conflict::WeakCover)
                && !d.reusable)
    );
}

#[test]
fn routing_transaction_pins_target_and_rechecks_conflict_and_disk() {
    let f = Fixture::new();
    let first = f.finish(&f.index(1, -10, HD), "a.mp4");
    let target = f.index(1, -12, HD);
    let query = |features: Features| {
        let target = target.clone();
        f.db.call(move |c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let report = decide_in(&tx, target, Intent::Automatic, features, &[])?;
            Ok(report
                .matches
                .into_iter()
                .filter(|d| d.reusable)
                .map(|d| d.local_id)
                .collect::<Vec<_>>())
        })
        .unwrap()
    };
    assert_eq!(query(Features::default()), [Some(first.local_id)]);
    f.finish_body(&f.index(1, -11, HD), "b.mp4", b"intro-B");
    assert!(query(Features::default()).is_empty());
    assert_eq!(query(body(BODY)), [Some(first.local_id)]);
    fs::remove_file(f.dir.path().join("a.mp4")).unwrap();
    assert!(query(body(BODY)).is_empty());
}

#[test]
fn automatic_high_variant_must_also_be_undisputed() {
    let f = Fixture::new();
    f.finish(&f.index(1, -10, HD), "a.mp4");
    let mut target = f.index(1, -12, HD);
    target.file.source = "low".into();
    assert!(f.check(&target, Features::default())[0].reusable);
    assert!(!f.check(&target, body(b"intro-B"))[0].reusable);
    f.finish_body(&f.index(1, -11, HD), "b.mp4", b"intro-B");
    let matches = f.check(&target, Features::default());
    assert_eq!(matches.len(), 2);
    assert!(matches.iter().all(|m| !m.reusable
        && m.relation == Relation::OtherQuality
        && m.conflicts.contains(&Conflict::Digest)));
}
