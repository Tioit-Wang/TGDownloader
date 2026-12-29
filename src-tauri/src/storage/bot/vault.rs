//! Account-bound protection: current-user DPAPI on Windows, local AEAD on Unix.
use super::*;
use rusqlite::OptionalExtension;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
use std::ptr::{null, null_mut};
#[cfg(unix)]
use unix::transform;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    },
};

#[cfg(windows)]
fn transform(
    _: &rusqlite::Connection,
    account: i64,
    input: &mut [u8],
    protect: bool,
) -> Result<Vec<u8>> {
    if account <= 0 || input.is_empty() || input.len() > 8192 {
        return Err(Error::WrongAccount);
    }
    let mut label = format!("TGDownloader/bot-token/v1/{account}").into_bytes();
    let blob = |v: &mut [u8]| CRYPT_INTEGER_BLOB {
        cbData: v.len() as u32,
        pbData: v.as_mut_ptr(),
    };
    let source = blob(input);
    let entropy = blob(&mut label);
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: source and entropy live through the synchronous call. Windows allocates
    // the output on success; copy it once and clear the allocation before LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &source,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &source,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err(Error::WrongAccount);
        }
        let data = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = data.to_vec();
        wipe(data);
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}
fn wipe(bytes: &mut [u8]) {
    for b in bytes {
        // SAFETY: exclusive reference to an initialized byte.
        unsafe { std::ptr::write_volatile(b, 0) }
    }
}
// Deliberately neither Debug nor Serialize. Never return this through IPC.
pub struct Token(Vec<u8>);
impl Drop for Token {
    fn drop(&mut self) {
        wipe(&mut self.0)
    }
}
impl Token {
    pub fn parse(raw: String) -> Result<Self> {
        Self::checked(raw.into_bytes())
    }
    fn checked(bytes: Vec<u8>) -> Result<Self> {
        let token = Self(bytes);
        let (id, secret) = token.expose().split_once(':').ok_or(Error::WrongAccount)?;
        if !id.bytes().all(|b| b.is_ascii_digit())
            || id.starts_with('0')
            || id.parse::<i64>().is_err()
            || !(30..=128).contains(&secret.len())
            || !secret
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(Error::WrongAccount);
        }
        Ok(token)
    }
    pub fn expose(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or_default()
    }
}
impl Store {
    pub fn save_bot_token(&self, account: i64, mut token: Token) -> Result<()> {
        self.call(move |db| {
            // Serialize first-use key creation across connections and processes.
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let sealed = transform(&tx, account, &mut token.0, true)?;
            tx.execute(
                "INSERT INTO bot_tokens(account,sealed) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET sealed=excluded.sealed",
                params![account, sealed],
            )?;
            tx.commit()?;
            Ok(())
        })
    }
    pub fn load_bot_token(&self, account: i64) -> Result<Option<Token>> {
        self.call(move |db| {
            let sealed: Option<Vec<u8>> = db
                .query_row(
                    "SELECT sealed FROM bot_tokens WHERE account=?",
                    [account],
                    |r| r.get(0),
                )
                .optional()?;
            sealed
                .map(|mut bytes| Token::checked(transform(db, account, &mut bytes, false)?))
                .transpose()
        })
    }
    pub fn forget_bot_token(&self, account: i64) -> Result<()> {
        self.call(move |db| {
            db.execute("DELETE FROM bot_tokens WHERE account=?", [account])?;
            Ok(())
        })
    }
}
#[test]
fn bot_vault_reopen_account_tamper_and_forget() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("db");
    let db = Store::open(&path).unwrap();
    db.register(42, "a".repeat(64)).unwrap();
    let sample = format!("42:{}", "x".repeat(35));
    assert!(Token::parse(format!("bot{sample}")).is_err());
    assert!(Token::parse(format!("{sample}\n")).is_err());
    db.save_bot_token(42, Token::parse(sample.clone()).unwrap())
        .unwrap();
    let mut blob: Vec<u8> = db
        .call(|db| Ok(db.query_row("SELECT sealed FROM bot_tokens", [], |r| r.get(0))?))
        .unwrap();
    assert!(!blob.windows(sample.len()).any(|v| v == sample.as_bytes()));
    db.call(move |db| {
        let mut copy = blob.clone();
        assert!(transform(db, 43, &mut copy, false).is_err());
        let i = blob.len() / 2;
        blob[i] ^= 1;
        assert!(transform(db, 42, &mut blob, false).is_err());
        Ok(())
    })
    .unwrap();
    drop(db);
    let db = Store::open(&path).unwrap();
    assert!(db.load_bot_token(42).unwrap().unwrap().expose() == sample);
    assert!(db.load_bot_token(43).unwrap().is_none());
    db.forget_bot_token(42).unwrap();
    assert!(db.load_bot_token(42).unwrap().is_none());
}
