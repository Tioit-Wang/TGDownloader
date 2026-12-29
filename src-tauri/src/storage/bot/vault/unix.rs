//! A per-profile key outside SQLite protects database-only copies. The same
//! Unix user (or a backup containing both files) can still decrypt the tokens.
use super::{Error, Result, wipe};
use crate::storage::unix::{directory, owned};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use rusqlite::Connection;
use std::{
    fs::{File, Metadata, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

const HEADER: &[u8] = b"TGD-BOT\x01";
const LABEL: &str = "TGDownloader/bot-token/unix/v1";
const VAULT: &str = ".bot-vault";
const KEY: &str = "key-v1";

struct Secret([u8; 32]);
impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

fn check(meta: &Metadata) -> Result<()> {
    if !meta.is_file() || !owned(meta) || meta.nlink() != 1 || meta.mode() & 0o7777 != 0o600 {
        return Err(Error::WrongAccount);
    }
    Ok(())
}

fn key(db: &Connection, save: bool) -> Result<LessSafeKey> {
    // The main database is the first entry. A direct PRAGMA cannot be shadowed
    // by a table or view in a restored database.
    let name: String = db.query_row("PRAGMA database_list", [], |r| r.get(2))?;
    let parent = Path::new(&name).parent().ok_or(Error::WrongAccount)?;
    let dir = directory(&parent.join(VAULT), true).map_err(|_| Error::WrongAccount)?;
    let path = dir.join(KEY);
    let mut secret = Secret([0; 32]);
    let mut options = OpenOptions::new();
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    match path.symlink_metadata() {
        Ok(meta) => {
            check(&meta)?;
            let mut file = options
                .read(true)
                .open(&path)
                .map_err(|_| Error::WrongAccount)?;
            let meta = file.metadata().map_err(|_| Error::WrongAccount)?;
            check(&meta)?;
            if meta.len() != secret.0.len() as u64 {
                return Err(Error::WrongAccount);
            }
            file.read_exact(&mut secret.0)
                .map_err(|_| Error::WrongAccount)?;
        }
        Err(e) if save && e.kind() == ErrorKind::NotFound => {
            // An existing ciphertext must never be orphaned by silently rekeying.
            if db.query_row("SELECT EXISTS(SELECT 1 FROM bot_tokens)", [], |r| {
                r.get::<_, bool>(0)
            })? {
                return Err(Error::WrongAccount);
            }
            getrandom::fill(&mut secret.0).map_err(|_| Error::WrongAccount)?;
            let mut file = options
                .write(true)
                .mode(0o600)
                .create_new(true)
                .open(&path)
                .map_err(|_| Error::WrongAccount)?;
            check(&file.metadata().map_err(|_| Error::WrongAccount)?)?;
            file.write_all(&secret.0)
                .and_then(|_| file.sync_all())
                .and_then(|_| File::open(&dir)?.sync_all())
                .map_err(|_| Error::WrongAccount)?;
        }
        Err(_) => return Err(Error::WrongAccount),
    }
    let key = UnboundKey::new(&AES_256_GCM, &secret.0).map_err(|_| Error::WrongAccount)?;
    Ok(LessSafeKey::new(key))
}

pub(super) fn transform(
    db: &Connection,
    account: i64,
    input: &mut [u8],
    protect: bool,
) -> Result<Vec<u8>> {
    if account <= 0 || input.is_empty() || input.len() > 8192 {
        return Err(Error::WrongAccount);
    }
    let key = key(db, protect)?;
    let label = format!("{LABEL}/{account}");
    let aad = Aad::from(label.as_bytes());
    if protect {
        let mut nonce = [0; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|_| Error::WrongAccount)?;
        let tag = key
            .seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce), aad, input)
            .map_err(|_| Error::WrongAccount)?;
        Ok([HEADER, &nonce, input, tag.as_ref()].concat())
    } else {
        let body = input.strip_prefix(HEADER).ok_or(Error::WrongAccount)?;
        if body.len() <= NONCE_LEN + AES_256_GCM.tag_len() {
            return Err(Error::WrongAccount);
        }
        let nonce = Nonce::try_assume_unique_for_key(&body[..NONCE_LEN])
            .map_err(|_| Error::WrongAccount)?;
        let body = &mut input[HEADER.len() + NONCE_LEN..];
        let result = key
            .open_in_place(nonce, aad, body)
            .map(|bytes| bytes.to_vec())
            .map_err(|_| Error::WrongAccount);
        wipe(body);
        result
    }
}

#[test]
fn unix_seals_are_randomized_and_versioned() {
    use super::{Store, Token};
    let temp = tempfile::tempdir().unwrap();
    let db = Store::open(&temp.path().join("db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    let save = || {
        db.save_bot_token(42, Token::parse(format!("42:{}", "x".repeat(35))).unwrap())
            .unwrap();
        db.call(|db| {
            Ok(db.query_row("SELECT sealed FROM bot_tokens", [], |r| {
                r.get::<_, Vec<u8>>(0)
            })?)
        })
        .unwrap()
    };
    let mut first = save();
    let mut second = save();
    assert_ne!(first, second);
    second[HEADER.len() - 1] ^= 1;
    db.call(move |db| {
        assert!(transform(db, 42, &mut second, false).is_err());
        assert!(transform(db, 42, &mut first[..HEADER.len()], false).is_err());
        Ok(())
    })
    .unwrap();
}

#[test]
fn key_permissions_links_and_loss_fail_closed() {
    use super::{Store, Token};
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };
    let temp = tempfile::tempdir().unwrap();
    let db = Store::open(&temp.path().join("db")).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    let save = || db.save_bot_token(42, Token::parse(format!("42:{}", "x".repeat(35))).unwrap());
    save().unwrap();
    let dir = temp.path().join(VAULT);
    let key = dir.join(KEY);
    assert_eq!(dir.metadata().unwrap().mode() & 0o777, 0o700);
    assert_eq!(key.metadata().unwrap().mode() & 0o777, 0o600);
    fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(db.load_bot_token(42).is_err() && save().is_err());
    fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
    let copy = dir.join("copy");
    fs::hard_link(&key, &copy).unwrap();
    assert!(db.load_bot_token(42).is_err());
    fs::remove_file(&key).unwrap();
    symlink(&copy, &key).unwrap();
    assert!(db.load_bot_token(42).is_err() && save().is_err());
    fs::remove_file(&key).unwrap();
    assert!(db.load_bot_token(42).is_err() && save().is_err());
    assert!(!key.exists());
    fs::rename(copy, &key).unwrap();
    assert!(db.load_bot_token(42).unwrap().is_some());
    fs::write(&key, [0; 31]).unwrap();
    assert!(db.load_bot_token(42).is_err() && save().is_err());
}
