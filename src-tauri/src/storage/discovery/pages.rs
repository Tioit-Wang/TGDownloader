use super::*;
use crate::storage::catalog::Page;

struct Matcher<'a> {
    db: &'a Connection,
    f: Fence,
    scope: i64,
    activated: i64,
}
impl Matcher<'_> {
    fn consider(&self, row: &Value, message: i32, version: &str, event: Option<i64>) -> Result<()> {
        let db = self.db;
        let f = self.f;
        let published = row["date"].as_i64().ok_or(Error::StalePage)?;
        if row["peer"] != f.peer.to_string() || row["message_id"] != message {
            return Err(Error::StalePage);
        }
        let clock = if let Some(id) = event {
            // Observation time is not evidence of when the media changed.
            let Some(edit) = row["edit_date"].as_i64().filter(|v| *v >= self.activated) else {
                return Ok(());
            };
            if db.prepare_cached("SELECT 1 FROM discovery_intervals WHERE account=? AND peer=? AND grant_revision=? AND skip AND event_start<? AND event_stop>=?")?.exists(params![f.account,f.peer,f.grant,id,id])?{return Ok(())}
            edit
        } else {
            if message<=f.watermark||published<self.activated||db.prepare_cached("SELECT 1 FROM discovery_intervals WHERE account=? AND peer=? AND grant_revision=? AND skip AND start<? AND stop>=?")?.exists(params![f.account,f.peer,f.grant,message,message])?{return Ok(())}
            if db.prepare_cached("SELECT 1 FROM catalog_items i JOIN catalog_replacements e ON e.resource=i.id AND e.version=i.current_version WHERE i.scope=? AND i.message=? AND i.item=0")?.exists(params![self.scope,message])? {return Ok(())}
            published
        };
        if db.prepare_cached("SELECT 1 FROM discovery_activity WHERE account=? AND peer=? AND grant_revision=? AND message=? AND item=0 AND version=?")?.exists(params![f.account,f.peer,f.grant,message,version])? {return Ok(())}
        let (revision, rule) = revisions::at(db, f.account, f.peer, clock)?;
        let log = |matched: bool, result: &str, reason: &str| -> Result<()> {
            db.execute("INSERT INTO discovery_activity(account,peer,grant_revision,message,item,version,published,rule_revision,matched) VALUES(?,?,?,?,0,?,?,?,?)",params![f.account,f.peer,f.grant,message,version,published,revision,matched])?;
            db.execute(
                "INSERT INTO discovery_events(activity,result,reason) VALUES(?,?,?)",
                params![db.last_insert_rowid(), result, reason],
            )?;
            Ok(())
        };
        let source = match rule.choose(row) {
            Ok(s) => s,
            Err(reason) => return log(false, "filtered", reason),
        };
        if db.prepare_cached("SELECT 1 FROM catalog_items i WHERE scope=? AND message=? AND item=0 AND (
          remote NOT IN ('normal','replaced') OR current_version<>? OR NOT EXISTS(SELECT 1 FROM catalog_sources s WHERE s.resource=i.id AND s.version=i.current_version AND s.source=?))")?.exists(params![self.scope,message,version,source])?{return log(true,"failed","unavailable")}
        if db.prepare_cached("SELECT 1 FROM catalog_items i JOIN catalog_files x ON x.resource=i.id AND x.version=i.current_version WHERE scope=? AND message=? AND item=0 AND x.source=? AND x.missing=0")?.exists(params![self.scope,message,source])?{return log(true,"duplicate","local")}
        db.execute("INSERT INTO discovery_candidates(account,peer,grant_revision,message,item,version,source,published,rule_revision,root,directory,event,metadata)
          SELECT account,peer,?,?,?,?,?,?,?,root,?,?,? FROM tracking_grant_scope WHERE account=? AND peer=? ON CONFLICT DO NOTHING",
          params![f.grant,message,0,version,source,published,revision,rule.directory,event,row.to_string(),f.account,f.peer])?;
        Ok(())
    }
    fn replacements(&self) -> Result<(i64, bool)> {
        let mut q=self.db.prepare("SELECT e.id,i.message,e.version,d.metadata FROM catalog_replacements e JOIN catalog_items i ON i.id=e.resource
      JOIN catalog_replacement_policy p ON p.scope=i.scope AND e.id>p.after_event
      JOIN catalog_display d ON d.resource=e.resource AND d.version=e.version
      WHERE i.scope=? AND e.id>? AND i.item=0 AND e.version=i.current_version ORDER BY e.id LIMIT 120")?;
        let mut rows = q.query(params![self.scope, self.f.last_event])?;
        let mut last = self.f.last_event;
        let mut count = 0;
        while let Some(r) = rows.next()? {
            last = r.get(0)?;
            let row: Value =
                serde_json::from_str(&r.get::<_, String>(3)?).map_err(|_| Error::StalePage)?;
            self.consider(&row, r.get(1)?, &r.get::<_, String>(2)?, Some(last))?;
            count += 1;
        }
        Ok((last, count == 120))
    }
}
impl Store {
    pub(crate) fn discovery_page(&self, f: Fence, page: Page, rows: Vec<Value>) -> Result<bool> {
        self.call(move|db|{
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        f.check(&tx)?;
        let lo=page.scanned.lo;let hi=page.scanned.hi;
        if !f.active()||page.account!=f.account||page.peer!=f.peer||page.cursor!=f.cursor.map(|c|c-1)||page.cursor.is_some_and(|c|c!=hi)||lo<1||hi<lo||rows.len()!=page.resources.len(){return Err(Error::StalePage)}
        let (scope,activated,replacement):(i64,i64,bool)=tx.query_row("SELECT c.id,s.activated_at,s.replacement FROM tracking_grant_scope s JOIN catalog_groups c USING(account,peer) WHERE s.account=? AND s.peer=?",[f.account,f.peer],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        let matcher=Matcher{db:&tx,f,scope,activated};
        for (r,row) in page.resources.iter().zip(&rows){
            let message=r.key.message;
            if !(lo..=hi).contains(&message)||r.key.item!=0||row["media_id"]!=r.version||row["date"]!=r.published{return Err(Error::StalePage)}
            if message<=f.watermark{continue}
            let version:Option<String>=tx.query_row("SELECT current_version FROM catalog_items WHERE scope=? AND message=? AND item=0",params![scope,message],|q|q.get(0)).optional()?;
            matcher.consider(row,message,version.as_deref().unwrap_or(&r.version),None)?;
        }
        let (last,more)=if replacement{matcher.replacements()?}else{(f.last_event,false)};
        // Exclusive descending offset: once lo-1 reaches the old watermark,
        // the entire interval through the original head has been inspected.
        let gap=lo-1>f.watermark;
        let top=f.ceiling.unwrap_or(hi).max(f.watermark);
        tx.execute("UPDATE discovery_state SET watermark=?,cursor=?,ceiling=?,last_event=? WHERE account=? AND peer=?",params![if gap{f.watermark}else{top},gap.then_some(lo),gap.then_some(top),last,f.account,f.peer])?;
        tx.commit()?;Ok(gap||more)
    })
    }
}
