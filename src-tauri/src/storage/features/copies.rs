//! A copy is an independent entity. Match its own receipt, not today's task rowid.
use super::*;
use crate::media::video::CopyOpener;

#[derive(Clone, PartialEq)]
struct Registered {
    id: i64,
    generation: Option<i64>,
    source: Source,
}
fn registered(
    c: &Connection,
    s: &Scope,
    hash: &str,
    size: i64,
    id: Option<i64>,
) -> crate::storage::Result<Vec<Registered>> {
    s.check(c)?;
    let mut stmt=c.prepare_cached("SELECT m.copy_id,m.peer,m.message,m.media,m.path,m.relative,m.finished,m.attempt,m.receipt_copy,e.generation
      FROM media_copies m LEFT JOIN sharing_entities e USING(account,path,bytes,digest)
      WHERE m.account=?1 AND m.root=?2 AND m.digest=?3 AND m.bytes=?4 AND (?5 IS NULL OR m.copy_id=?5)
      ORDER BY m.copy_id")?;
    let rows = stmt.query_map(params![s.account, s.root, hash, size, id], |r| {
        Ok(Registered {
            id: r.get(0)?,
            generation: r.get(9)?,
            source: Source {
                id: r.get(0)?,
                peer: r.get(1)?,
                message: r.get(2)?,
                media: r.get(3)?,
                path: r.get(4)?,
                relative: r.get(5)?,
                bound: r.get(5)?,
                finished: r.get(6)?,
                attempt: r.get(7)?,
                receipt: r.get(8)?,
                digest: hash.into(),
                bytes: size,
                favorite: false,
                duration: None,
                version: None,
                quality: None,
                metadata: None,
            },
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
fn independent(file: &File) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata().is_ok_and(|m| m.nlink() == 1)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: live borrowed handle and matching writable output buffer.
        unsafe {
            GetFileInformationByHandle(file.as_raw_handle(), &mut info) != 0
                && info.nNumberOfLinks == 1
                && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
        }
    }
}
impl Registered {
    fn check(&self, c: &Connection, s: &Scope) -> crate::storage::Result<()> {
        if self.generation.is_none()
            || registered(c, s, &self.source.digest, self.source.bytes, Some(self.id))?.first()
                != Some(self)
        {
            return Err(Error::StalePage);
        }
        Ok(())
    }
    fn file(&self, s: &Scope) -> Option<(File, String)> {
        open(s, &self.source).filter(|(f, _)| independent(f))
    }
    fn opener(&self, s: &Scope, stamp: String) -> CopyOpener {
        let (copy, scope) = (self.clone(), s.clone());
        std::sync::Arc::new(move |db, user, root| {
            if user != scope.account || root != scope.root {
                return None;
            }
            let (copy, scope, stamp) = (copy.clone(), scope.clone(), stamp.clone());
            db.call(move |c| {
                copy.check(c, &scope)?;
                let (file, current) = copy.file(&scope).ok_or(Error::StalePage)?;
                if current != stamp {
                    return Err(Error::StalePage);
                }
                Ok((file, copy.source.path.into(), copy.source.bytes as u64))
            })
            .ok()
        })
    }
    fn verify(&self, db: &Store, s: &Scope) -> Result<(&'static str, Option<CopyOpener>)> {
        let Some((file, stamp)) = self.file(s) else {
            return Ok(("missing", None));
        };
        if self.generation.is_none() {
            return Ok(("changed", None));
        }
        let (scope, copy, key) = (s.clone(), self.clone(), stamp.clone());
        let cached=db.call(move|c|{
            copy.check(c,&scope)?;
            Ok(c.query_row("SELECT digest FROM video_features WHERE account=? AND root=? AND path=? AND stamp=? AND bytes=? AND algorithm=?",params![scope.account,scope.root,copy.source.path,key,copy.source.bytes,VERSION],|r|r.get::<_,String>(0)).optional()?)
        }).map_err(|_|STALE)?;
        let actual = if let Some(v) = cached {
            v
        } else {
            let Ok(actual) = digest(&file, &|| false) else {
                return Ok(("missing", None));
            };
            let (scope, copy, key, value) =
                (s.clone(), self.clone(), stamp.clone(), actual.clone());
            db.call(move |c| {
                let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                copy.check(&tx, &scope)?;
                let (_guard, current) = copy.file(&scope).ok_or(Error::StalePage)?;
                if current != key {
                    return Err(Error::StalePage);
                }
                tx.execute(
                    "INSERT OR REPLACE INTO video_features VALUES(?,?,?,?,?,?,?)",
                    params![
                        scope.account,
                        scope.root,
                        copy.source.path,
                        key,
                        copy.source.bytes,
                        value,
                        VERSION
                    ],
                )?;
                tx.commit()?;
                Ok(())
            })
            .map_err(|_| STALE)?;
            actual
        };
        if actual != self.source.digest {
            return Ok(("changed", None));
        }
        Ok(("ready", Some(self.opener(s, stamp))))
    }
}
pub(super) fn append(
    db: &Store,
    s: &Scope,
    target: &Item,
    playback: &LocalPlayback,
    answer: &mut Value,
    missing: &mut i32,
) -> Result<()> {
    let (scope, hash, size) = (s.clone(), target.src.digest.clone(), target.src.bytes);
    let copies = db
        .call(move |c| registered(c, &scope, &hash, size, None))
        .map_err(|_| STALE)?;
    let mut checked = Vec::new();
    for copy in copies {
        let (state, opener) = copy.verify(db, s)?;
        checked.push((copy, state, opener));
    }
    for (copy, state, opener) in checked {
        let (group, reason) = match state {
            "ready" => ("exact", "另存副本，正文 SHA-256 与字节数一致"),
            "changed" => ("unavailable", "另存副本与登记信息不符"),
            _ => ("unavailable", "另存副本缺失或不可访问"),
        };
        if let Some(resolve) = &opener {
            resolve(db, s.account, &s.root).ok_or(STALE)?;
        } else {
            *missing += 1;
        }
        let mut item = Item {
            src: copy.source,
            stamp: None,
            actual: None,
            detail: target.detail.clone(),
        };
        item.src.id = playback.copy_id(opener)?;
        let mut result = entry(&item, state, vec![reason.into()]);
        result["row"]["copy"] = json!(true);
        answer[group].as_array_mut().ok_or(STALE)?.push(result);
    }
    Ok(())
}
