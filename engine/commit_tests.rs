//! Synthetic IPC preflight, final publication race and checkpoint retry.
use super::*;
use std::{fs, io::Write};

struct Sandbox(PathBuf);
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn fixture() -> (Sandbox, paths::Root, Item) {
    let dir = std::env::temp_dir().join(format!("tgd-commit-{}", getrandom::u64().unwrap()));
    fs::create_dir(&dir).unwrap();
    let profile = dir.join("profile");
    fs::create_dir(&profile).unwrap();
    let root = paths::Root::open(&dir.join("media"), &profile).unwrap();
    let item = Item {
        peer: "-1000000000008".into(),
        message_id: 7,
        media_id: "document:12".into(),
        size: 3,
        path: "sub/clip.bin".into(),
    };
    (Sandbox(dir), root, item)
}

fn preflight(out: &Output, item: &Item, user: i64) -> Result<Option<Value>> {
    let key = item.key(user, out.stable())?;
    let verify = check(&out.path, &key)?;
    complete(&out.path, &key, &verify, item.size, watch::channel(false).1)
}

#[test]
fn legacy_digest_is_scoped_and_requires_the_exact_bytes() {
    let (_dir, root, mut item) = fixture();
    let out = root.output(&item.path, true).unwrap();
    let key = item.key(1, out.stable()).unwrap();
    let digest = format!("{:x}", Sha256::digest(b"old"));
    fs::write(&out.path, b"old").unwrap();
    assert_eq!(preflight(&out, &item, 1), Err("output_exists"));
    assert!(!receipt(&out.path, &key).exists());
    fs::write(receipt(&out.path, &key), digest.to_uppercase()).unwrap();
    assert_eq!(
        preflight(&out, &item, 1),
        Ok(Some(
            json!({"bytes":3,"sha256":digest,"skipped":true,"reused_bytes":3})
        ))
    );
    assert_eq!(preflight(&out, &item, 2), Err("output_exists"));
    let old = item.clone();
    item.media_id = "document:13".into();
    assert_eq!(preflight(&out, &item, 1), Err("output_exists"));
    assert_eq!(fs::read(&out.path).unwrap(), b"old");
    assert_eq!(fs::read_dir(out.path.parent().unwrap()).unwrap().count(), 2);
    fs::write(&out.path, b"new").unwrap();
    assert_eq!(preflight(&out, &old, 1), Err("sha256_mismatch"));
    assert_eq!(fs::read(&out.path).unwrap(), b"new");
}

async fn race(other: &'static [u8; 3]) {
    let (_dir, root, item) = fixture();
    let out = Arc::new(root.output(&item.path, true).unwrap());
    let key = item.key(1, out.stable()).unwrap();
    let identity = format!("tmd-v2:{key}");
    let expected: [u8; 32] = Sha256::digest(b"new").into();
    assert_eq!(preflight(&out, &item, 1), Ok(None));
    let verify = check(&out.path, &key).unwrap();
    let dest = out.path.clone();
    let target = transfer::Target {
        path: &out.path,
        directory: Some(out.clone()),
        check: Some(Box::new(move |digest| {
            assert_eq!(digest, expected);
            verify.verify(digest)?;
            // Deterministic interleaving: the writer already synced and checked
            // its open file, but has not yet attempted the exclusive rename.
            fs::File::create_new(dest)
                .unwrap()
                .write_all(other)
                .unwrap();
            Ok(())
        })),
    };
    let result = transfer::download_to(
        target,
        &identity,
        item.size,
        1,
        128 << 10,
        |_, _| async { Ok(b"new".to_vec()) },
        |_, _| {},
    )
    .await;
    assert_eq!(result.unwrap_err(), "output_exists");
    transfer::drain_output(&out.path).await;
    assert_eq!(fs::read(&out.path).unwrap(), other);
    let part = transfer::checkpoint_data(&out.path, &identity, item.size, 128 << 10);
    assert_eq!(fs::read(&part).unwrap(), b"new");
    let retry = preflight(&out, &item, 1);
    assert!(
        matches!(retry, Err("output_exists" | "sha256_mismatch")),
        "{retry:?}"
    );
    assert_eq!(retry, Err("output_exists"));
    assert_eq!(fs::read(&out.path).unwrap(), other);

    // Only the fixture removes the competitor. Resume verified bytes without RPC.
    fs::remove_file(&out.path).unwrap();
    assert_eq!(preflight(&out, &item, 1), Ok(None));
    let verify = check(&out.path, &key).unwrap();
    let disk = transfer::download_to(
        transfer::Target {
            path: &out.path,
            directory: Some(out.clone()),
            check: Some(Box::new(move |digest| verify.verify(digest))),
        },
        &identity,
        item.size,
        1,
        128 << 10,
        |_, _| async { panic!("checkpoint not reused") },
        |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(disk.verified_sha256, Some(expected));
    assert!(!part.exists());
    assert_eq!(fs::read(&out.path).unwrap(), b"new");
    assert_eq!(preflight(&out, &item, 1).unwrap().unwrap()["skipped"], true);
}

#[tokio::test]
async fn same_size_competitor_is_never_overwritten_or_reused() {
    race(b"old").await;
}

#[tokio::test]
async fn identical_competitor_does_not_inherit_unpublished_receipt() {
    race(b"new").await;
}

#[test]
fn only_the_matching_data_part_blocks_legacy_reuse() {
    let (_dir, root, item) = fixture();
    let out = root.output(&item.path, true).unwrap();
    let key = item.key(1, out.stable()).unwrap();
    let digest = format!("{:x}", Sha256::digest(b"old"));
    fs::write(&out.path, b"old").unwrap();
    fs::write(receipt(&out.path, &key), digest).unwrap();
    let data = |user, block| {
        let id = format!("tmd-v2:{}", item.key(user, out.stable()).unwrap());
        transfer::checkpoint_data(&out.path, &id, item.size, block)
    };
    fs::write(data(2, 128 << 10), b"old").unwrap();
    for block in [128 << 10, 256 << 10, 512 << 10] {
        let part = data(1, block);
        fs::write(part.with_extension("sha256.part"), [0; 32]).unwrap();
        assert_eq!(preflight(&out, &item, 1).unwrap().unwrap()["skipped"], true);
        fs::write(&part, b"old").unwrap();
        assert_eq!(preflight(&out, &item, 1), Err("output_exists"));
        fs::remove_file(part).unwrap();
    }
    assert_eq!(fs::read(&out.path).unwrap(), b"old");
}

#[tokio::test]
async fn restart_proof_is_post_rename_and_rejects_identical_replacements() {
    let (_dir, root, item) = fixture();
    let out = Arc::new(root.output(&item.path, true).unwrap());
    let key = item.key(1, out.stable()).unwrap();
    let token = "a".repeat(64);
    let verify = check(&out.path, &key).unwrap();
    let disk = transfer::download_to(
        transfer::Target {
            path: &out.path,
            directory: Some(out.clone()),
            check: Some(Box::new(move |digest| verify.verify(digest))),
        },
        &format!("tmd-v2:{key}"),
        item.size,
        1,
        128 << 10,
        |_, _| async { Ok(b"new".to_vec()) },
        |_, _| {},
    )
    .await
    .unwrap();
    let digest = queue::hex_digest(disk.verified_sha256.unwrap());
    let lookup = |user, challenge: &str| {
        let reopened = root.output(&item.path, false).unwrap();
        let key = item.key(user, reopened.stable()).unwrap();
        proof::lookup(
            &reopened,
            &key,
            item.size,
            challenge,
            watch::channel(false).1,
        )
        .unwrap()
    };
    assert!(lookup(1, &token).is_null());
    proof::record(
        &out.path,
        &key,
        &token,
        disk.published_identity.unwrap(),
        &digest,
    )
    .unwrap();
    assert_eq!(
        lookup(1, &token),
        json!({"published_v1":token,"sha256":digest,"bytes":3,"reused_bytes":0})
    );
    assert!(lookup(1, &"b".repeat(64)).is_null());
    assert!(lookup(2, &token).is_null());
    fs::rename(&out.path, out.path.with_extension("orig")).unwrap();
    fs::write(&out.path, b"new").unwrap();
    assert!(lookup(1, &token).is_null());
}
