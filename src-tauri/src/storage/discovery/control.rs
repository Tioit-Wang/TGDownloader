use super::*;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    generation: i64,
    global: Rule,
    global_revision: i64,
    groups: Vec<Group>,
    #[serde(skip_serializing_if = "Option::is_none")]
    change: Option<revisions::Change>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    peer: String,
    grant_revision: i64,
    revision: i64,
    baseline: i32,
    watermark: i32,
    cursor: Option<i32>,
    paused: bool,
    index_paused: bool,
    rules: Option<Rule>,
    replacement: bool,
    candidates: i64,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Action {
    Global,
    Group,
    Inherit,
    Pause,
    ResumeSkip,
    ResumeCatchUp,
    PauseIndex,
    ResumeIndex,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control {
    pub(crate) account: String,
    peer: Option<String>,
    generation: i64,
    grant_revision: Option<i64>,
    revision: i64,
    action: Action,
    rules: Option<Rule>,
    global_revision: Option<i64>,
    #[serde(default)]
    recheck: bool,
}
impl Control {
    pub(crate) fn remote(&self) -> bool {
        matches!(
            self.action,
            Action::Pause | Action::ResumeCatchUp | Action::ResumeSkip
        )
    }
    pub(crate) fn peer(&self) -> Result<i64> {
        self.peer
            .as_ref()
            .and_then(|s| {
                s.parse::<i64>()
                    .ok()
                    .filter(|n| *n < 0 && n.to_string() == *s)
            })
            .ok_or(Error::StalePage)
    }
    pub(crate) fn verify(&self, f: Fence) -> Result<()> {
        if self.generation != f.generation
            || self.revision != f.revision
            || self.grant_revision != Some(f.grant)
            || self.peer()? != f.peer
            || self.account != f.account.to_string()
            || self.rules.is_some()
            || self.recheck
            || self.global_revision.is_some()
            || !self.remote()
            || f.active() != (self.action == Action::Pause)
        {
            return Err(Error::StalePage);
        }
        Ok(())
    }
}
pub(super) fn defaults(db: &Connection, account: i64) -> Result<(i64, Rule)> {
    let row: Option<(i64, String)> = db
        .query_row(
            "SELECT revision,rules FROM discovery_defaults WHERE account=?",
            [account],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match row {
        Some((n, s)) => Ok((n, Rule::decode(s)?)),
        None => Ok((0, Rule::default())),
    }
}
fn state(db: &Connection, account: i64) -> Result<State> {
    let generation = generation(db, account)?;
    let (global_revision, global) = defaults(db, account)?;
    let mut q=db.prepare("SELECT d.peer,d.grant_revision,d.revision,s.baseline,d.watermark,d.cursor,d.pause_head IS NOT NULL,d.index_paused,d.rules,s.replacement,
        (SELECT count(*) FROM discovery_candidates c WHERE c.account=d.account AND c.peer=d.peer AND c.grant_revision=d.grant_revision)
        FROM discovery_state d JOIN tracking_grant_scope s USING(account,peer) JOIN tracking_grants g USING(account,peer) JOIN tracked_groups t USING(account,peer)
        WHERE d.account=? AND g.enabled=1 AND g.revision=d.grant_revision AND t.removed_at IS NULL ORDER BY t.sort_key,d.peer")?;
    let mut rows = q.query([account])?;
    let mut groups = vec![];
    while let Some(r) = rows.next()? {
        groups.push(Group {
            peer: r.get::<_, i64>(0)?.to_string(),
            grant_revision: r.get(1)?,
            revision: r.get(2)?,
            baseline: r.get(3)?,
            watermark: r.get(4)?,
            cursor: r.get(5)?,
            paused: r.get(6)?,
            index_paused: r.get(7)?,
            rules: r
                .get::<_, Option<String>>(8)?
                .map(Rule::decode)
                .transpose()?,
            replacement: r.get(9)?,
            candidates: r.get(10)?,
        })
    }
    Ok(State {
        generation,
        global,
        global_revision,
        groups,
        change: None,
    })
}
impl Store {
    pub(crate) fn discovery_state(&self, account: i64) -> Result<State> {
        self.call(move |db| {
            let tx = db.transaction()?;
            state(&tx, account)
        })
    }
    pub(crate) fn discovery_control(
        &self,
        account: i64,
        c: Control,
        boundary: Option<(Fence, i32)>,
    ) -> Result<State> {
        self.call(move|db|{
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if generation(&tx,account)?!=c.generation||account.to_string()!=c.account{return Err(Error::WrongAccount)}
        let mut change=None;
        if !matches!(c.action,Action::Group|Action::Inherit) && (c.recheck || c.global_revision.is_some()) {return Err(Error::StalePage)}
        if c.action==Action::Global {
            let rule=c.rules.ok_or(Error::StalePage)?;
            if rule.mode=="inherit"||c.peer.is_some()||c.grant_revision.is_some()||defaults(&tx,account)?.0!=c.revision{return Err(Error::StalePage)}
            tx.execute("INSERT INTO discovery_defaults VALUES(?,1,?) ON CONFLICT(account) DO UPDATE SET revision=revision+1,rules=excluded.rules",params![account,rule.encode()?])?;
            change=Some(revisions::save(&tx,account,None,false)?);
        }else if matches!(c.action,Action::Group|Action::Inherit){
            let peer=c.peer()?;
            let f=fence(&tx,account,peer)?;
            crate::storage::access::guard(&tx,account,peer)?;
            if f.revision!=c.revision || Some(f.grant)!=c.grant_revision || Some(f.global)!=c.global_revision
                || (c.action==Action::Group)!=c.rules.is_some() || (c.recheck && !f.active()) {return Err(Error::StalePage)}
            let encoded=c.rules.map(|r|r.encode()).transpose()?;
            if tx.execute("UPDATE discovery_state SET rules=?,revision=revision+1 WHERE account=? AND peer=? AND grant_revision=? AND revision=?",params![encoded,account,peer,f.grant,f.revision])?!=1{return Err(Error::StalePage)}
            change=Some(revisions::save(&tx,account,Some(peer),c.recheck)?);
        }else if c.remote(){
            let (f,head)=boundary.ok_or(Error::StalePage)?;c.verify(f)?;f.check(&tx)?;
            if head<f.ceiling.unwrap_or(f.watermark)||f.paused.is_some_and(|p|head<p){return Err(Error::StalePage)}
            if let Some(start)=f.paused{
                tx.execute("INSERT INTO discovery_intervals SELECT account,peer,grant_revision,?,?,pause_event,(SELECT coalesce(max(id),0) FROM catalog_replacements),? FROM discovery_state WHERE account=? AND peer=?",params![start,head,c.action==Action::ResumeSkip,account,f.peer])?;
                // Do not advance over an unfinished pre-pause gap. Subsequent
                // scans will skip precisely (start,head] and finish the gap.
                tx.execute("UPDATE discovery_state SET pause_head=NULL,pause_event=NULL,revision=revision+1,watermark=CASE WHEN ? AND watermark=? AND cursor IS NULL THEN ? ELSE watermark END WHERE account=? AND peer=?",params![c.action==Action::ResumeSkip,start,head,account,f.peer])?;
            }else{
                tx.execute("UPDATE discovery_state SET pause_head=?,pause_event=(SELECT coalesce(max(id),0) FROM catalog_replacements),revision=revision+1 WHERE account=? AND peer=?",params![head,account,f.peer])?;
            }
        }else{
            let paused=c.action==Action::PauseIndex;
            if c.rules.is_some()||tx.execute("UPDATE discovery_state SET index_paused=?1,revision=revision+1 WHERE account=?2 AND peer=?3 AND grant_revision=?4 AND revision=?5 AND index_paused<>?1 AND EXISTS(SELECT 1 FROM tracking_grants g JOIN tracked_groups t USING(account,peer) WHERE g.account=?2 AND g.peer=?3 AND g.revision=?4 AND g.enabled=1 AND t.removed_at IS NULL)",params![paused,account,c.peer()?,c.grant_revision,c.revision])?!=1{return Err(Error::StalePage)}
        }
        let mut snapshot=state(&tx,account)?;snapshot.change=change;tx.commit()?;Ok(snapshot)
    })
    }
}
