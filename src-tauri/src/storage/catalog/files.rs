use super::*;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek},
    path::Component,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileKey {
    pub key: Key,
    pub version: String,
    pub source: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Variant {
    pub version: String,
    pub source: String,
    pub quality: String,
    pub local: Local,
}

// Hash only on explicit access. A playback lease keeps this exact handle, never a path.
fn verified(root: &str, relative: &str, digest: &str) -> Option<File> {
    let base = Path::new(root);
    let sub = Path::new(relative);
    if relative.contains(':') || sub.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    let path = base.join(sub).canonicalize().ok()?;
    if !path.starts_with(base) || !path.is_file() {
        return None;
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1 | 4); // FILE_SHARE_READ | FILE_SHARE_DELETE, no in-place edits
    }
    let mut f = options.open(&path).ok()?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = f.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    let actual = hash
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if actual != digest || f.stream_position().ok()? == 0 {
        return None;
    }
    f.rewind().ok()?;
    Some(f)
}
fn resource(db: &Connection, id: i64, k: &FileKey) -> Result<i64> {
    db.query_row("SELECT resource FROM catalog_items JOIN catalog_sources ON resource=id WHERE scope=? AND message=? AND item=? AND version=? AND source=?",params![id,k.key.message,k.key.item,k.version,k.source],|r|r.get(0)).optional()?.ok_or(Error::StalePage)
}
impl Store {
    pub fn catalog_variants(&self, t: Ticket, key: Key) -> Result<Vec<Variant>> {
        self.call(move|db|{
            let (id,root)=scope(db,t)?;
            let mut q=db.prepare("SELECT s.version,s.source,s.quality,
                (SELECT max(CASE WHEN f.root<>? THEN 1 WHEN f.missing THEN 2 ELSE 3 END) FROM catalog_files f WHERE (f.resource,f.version,f.source)=(s.resource,s.version,s.source))
                FROM catalog_sources s JOIN catalog_items i ON i.id=s.resource WHERE scope=? AND message=? AND item=? ORDER BY s.version=current_version DESC,s.version,s.source")?;
            Ok(q.query_map(params![root,id,key.message,key.item],|r|Ok(Variant{version:r.get(0)?,source:r.get(1)?,quality:r.get(2)?,local:match r.get::<_,Option<i64>>(3)?{Some(3)=>Local::Available,Some(2)=>Local::Missing,Some(1)=>Local::OtherDirectory,_=>Local::None}}))?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
    /// Digest comes from the trusted download receipt, not a client-supplied filename.
    pub fn catalog_attach(
        &self,
        t: Ticket,
        k: FileKey,
        relative: String,
        digest: String,
    ) -> Result<()> {
        let (_, root) = self.call(move |db| scope(db, t))?;
        verified(&root, &relative, &digest).ok_or(Error::StalePage)?;
        self.call(move|db|{
            let tx=db.transaction()?;let(id,root)=scope(&tx,t)?;let rid=resource(&tx,id,&k)?;
            tx.execute("INSERT INTO catalog_files VALUES(?,?,?,?,?,?,0) ON CONFLICT(resource,version,source,root) DO UPDATE SET relative=excluded.relative,digest=excluded.digest,missing=0",params![rid,k.version,k.source,root,relative,digest])?;
            tx.commit()?;Ok(())
        })
    }
    pub fn catalog_open_local(&self, t: Ticket, k: FileKey) -> Result<Option<File>> {
        let (rid,root,relative,digest,k)=self.call(move|db|{
            let (id,root)=scope(db,t)?;let rid=resource(db,id,&k)?;
            let (relative,digest):(String,String)=db.query_row("SELECT relative,digest FROM catalog_files WHERE resource=? AND version=? AND source=? AND root=?",params![rid,k.version,k.source,root],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(Error::StalePage)?;
            Ok((rid,root,relative,digest,k))
        })?;
        let file = verified(&root, &relative, &digest);
        self.call(move|db|{
            let tx=db.transaction()?;scope(&tx,t)?;
            if tx.execute("UPDATE catalog_files SET missing=? WHERE resource=? AND version=? AND source=? AND root=? AND relative=? AND digest=?",params![file.is_none(),rid,k.version,k.source,root,relative,digest])?!=1{return Err(Error::StalePage)}
            tx.commit()?;Ok(file)
        })
    }
}
