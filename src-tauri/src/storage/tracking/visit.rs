//! An explicit, foreground-only visit. TEMP state belongs to the desktop Store's
//! connection: reopening a profile can never resurrect an old visit. Every network
//! operation still has to verify the live dialog and obey the platform wait.
use super::*;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    account: String,
    root: String,
    generation: i64,
    peer: String,
    revision: i64,
    root_epoch: i64,
    visit: String,
    open: bool,
}
const STALE: &str = "已离开群组或访问范围已改变";
const INIT: &str = "CREATE TEMP TABLE IF NOT EXISTS front_visit(
    slot INTEGER PRIMARY KEY CHECK(slot=1), account INTEGER NOT NULL, peer INTEGER NOT NULL,
    generation INTEGER NOT NULL, revision INTEGER NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL
) STRICT;";

fn valid(c: &Connection, account: i64, peer: i64, token: &str) -> Result<bool> {
    Ok(c.prepare("SELECT 1 FROM temp.front_visit v JOIN tracked_groups t USING(account,peer)
        JOIN catalog_roots r USING(account) JOIN active_accounts a ON a.id=v.account CROSS JOIN login_generation l
        WHERE v.account=? AND v.peer=? AND v.token=? AND t.removed_at IS NOT NULL
          AND t.permission='allowed' AND v.generation=l.generation AND v.revision=t.revision AND v.epoch=r.epoch
          AND (SELECT count(*) FROM active_accounts)=1")?.exists(params![account,peer,token])?)
}
impl Store {
    fn change_visit(&self, account: i64, request: Request) -> Result<()> {
        if request.account != account.to_string()
            || !(16..=64).contains(&request.visit.len())
            || !request
                .visit
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Err(Error::StalePage);
        }
        let peer = request
            .peer
            .parse::<i64>()
            .ok()
            .filter(|p| *p < 0 && p.to_string() == request.peer)
            .ok_or(Error::StalePage)?;
        // The Windows folder picker returns a DOS path while catalog_roots
        // stores the canonical spelling. Never require a live disk to revoke.
        let canonical = if request.open {
            let root = std::path::Path::new(&request.root);
            if !root.is_absolute() {
                return Err(Error::StalePage);
            }
            Some(
                root.canonicalize()
                    .map_err(|_| Error::StalePage)?
                    .into_os_string()
                    .into_string()
                    .map_err(|_| Error::StalePage)?,
            )
        } else {
            None
        };
        self.call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(INIT)?;
            // Retire and fence the previous page in one transaction. A late close
            // from A must not cancel a later visit to A, or a restored group.
            let retire = |open: bool| -> Result<()> {
                tx.execute("UPDATE catalog_groups SET revision=revision+1 WHERE (account,peer) IN
                    (SELECT v.account,v.peer FROM temp.front_visit v JOIN tracked_groups t USING(account,peer)
                    WHERE t.removed_at IS NOT NULL AND t.revision=v.revision AND (? OR (v.account=? AND v.peer=? AND v.token=?)))",
                    params![open,account,peer,request.visit])?;
                tx.execute("DELETE FROM temp.front_visit WHERE ? OR (account=? AND peer=? AND token=?)",params![open,account,peer,request.visit])?;
                Ok(())
            };
            if request.open {
                if generation(&tx,account)?!=request.generation || !tx.prepare("SELECT 1 FROM catalog_roots WHERE account=? AND root=? AND epoch=?")?
                    .exists(params![account,canonical,request.root_epoch])? {return Err(Error::StalePage)}
                retire(true)?;
                tx.execute("INSERT INTO temp.front_visit VALUES(1,?,?,?,?,?,?)",params![account,peer,request.generation,request.revision,request.root_epoch,request.visit])?;
                if !valid(&tx,account,peer,&request.visit)? {return Err(Error::StalePage)}
            } else {
                retire(false)?;
            }
            tx.commit()?;
            Ok(())
        })
    }
    /// Never let a visit authorize an idle read, another peer, or a tracked
    /// relationship after a remove/restore round trip.
    pub(crate) fn browse_scope(
        &self,
        account: i64,
        peer: i64,
        visit: Option<&str>,
        idle: bool,
    ) -> std::result::Result<(i64, i64, i64), &'static str> {
        if idle && visit.is_some() {
            return Err(STALE);
        }
        let visit = visit.map(str::to_owned);
        self.call(move|db|{
            let tx=db.transaction()?;
            let login=generation(&tx,account)?;
            crate::storage::access::guard(&tx,account,peer)?;
            if idle && tx.prepare("SELECT 1 FROM discovery_state d JOIN tracking_grants g USING(account,peer)
                WHERE account=? AND peer=? AND index_paused=1 AND g.enabled=1 AND g.revision=d.grant_revision")?
                .exists([account,peer])? { return Err(Error::StalePage); }
            if let Some(token)=&visit {
                tx.execute_batch(INIT)?;
                if !valid(&tx,account,peer,token)? {return Err(Error::StalePage)}
            }
            let grant=tx.query_row("SELECT t.revision,r.epoch FROM tracked_groups t JOIN catalog_roots r USING(account)
                WHERE t.account=? AND t.peer=? AND t.permission='allowed' AND (t.removed_at IS NOT NULL)=?",
                params![account,peer,visit.is_some()], |r|Ok((login,r.get(0)?,r.get(1)?)))?;
            Ok(grant)
        }).map_err(|_|STALE)
    }
}

#[tauri::command]
pub async fn tracking_visit(
    app: tauri::AppHandle,
    request: Request,
    proxy: String,
) -> std::result::Result<(), &'static str> {
    // Registration is local. browse::open checks the dialog before both
    // history and covers, even if a previous visit to this peer succeeded.
    let _ = proxy;
    tauri::async_runtime::spawn_blocking(move || {
        let (db, account, root) = crate::links::download::context(&app)?;
        if request.open && root != request.root {
            return Err(STALE);
        }
        db.change_visit(account, request).map_err(|_| STALE)
    })
    .await
    .map_err(|_| STALE)?
}

#[cfg(test)]
mod tests;
