use super::*;

#[derive(Serialize)]
pub(super) struct Group {
    peer: String,
    name: String,
    indexed: i64,
    covers: i64,
    total: Option<i64>,
    estimate: bool,
    stage: &'static str,
    paused: bool,
    reason: Option<&'static str>,
    reasons: Vec<&'static str>,
    priority: bool,
}

// CollectionStore.scopeKeyOf(JSON.stringify([account, root])). The preview
// table also contains local player frames and incomplete progressive prefixes.
pub(super) fn key(s: &Scope) -> String {
    let scope = serde_json::json!([s.account.to_string(), s.root]);
    let mut a = 0x811c9dc5u32;
    let mut b = 0x9e3779b9u32;
    for x in format!("tgd-collection-v1:{scope}").encode_utf16() {
        a = (a ^ x as u32).wrapping_mul(0x01000193);
        b = (b ^ x as u32).wrapping_mul(0x85ebca6b).rotate_left(13);
    }
    format!("{a:08x}{b:08x}")
}

pub(super) fn groups(c: &Connection, s: &Scope) -> Result<Vec<Group>> {
    // Cover.tsx stores either a bare identity or a photo-v1 envelope. Join
    // from cached identities, not from items × variants. Never count a blob
    // twice for variants or collapse distinct resources sharing the same blob.
    let mut q=c.prepare_cached("WITH refs AS MATERIALIZED (
        SELECT p.peer,CASE WHEN json_valid(p.resource) THEN
          CASE WHEN json_extract(p.resource,'$[1]')='photo-v1' THEN json_extract(p.resource,'$[0]') ELSE p.resource END END AS k
        FROM preview_ref p JOIN preview_blob b USING(account,digest)
        WHERE p.account=?1 AND p.peer<>'local' AND p.category IN ('cover','photo') AND p.variant='jpeg'
          AND p.valid_start=0 AND b.bytes BETWEEN 1 AND 8388608
    ), keys AS MATERIALIZED (SELECT peer,CASE WHEN json_valid(k) THEN k END AS k FROM refs),
    covers AS (
        SELECT g.id,count(DISTINCT i.id) AS n FROM keys p
        JOIN catalog_groups g ON g.account=?1 AND g.peer=CAST(p.peer AS INTEGER)
        JOIN catalog_items i ON i.scope=g.id AND i.message=json_extract(k,'$[2]') AND i.item=json_extract(k,'$[3]')
        WHERE json_extract(k,'$[0]')=?2 AND json_extract(k,'$[1]')=CAST(g.peer AS TEXT) AND p.peer=CAST(g.peer AS TEXT)
          AND (json_extract(k,'$[4]')=i.current_version OR EXISTS(SELECT 1 FROM catalog_sources src
              WHERE src.resource=i.id AND src.version=i.current_version AND src.source=json_extract(k,'$[4]')))
          AND (i.remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id)) GROUP BY g.id
    )
    SELECT t.peer, coalesce(nullif(CAST(json_extract(t.dialog,'$.title') AS TEXT),''),CAST(t.peer AS TEXT)),
      (SELECT count(*) FROM catalog_items i WHERE scope=g.id AND (remote<>'deleted' OR EXISTS(SELECT 1 FROM catalog_files WHERE resource=i.id))),
      coalesce(covers.n,0), CASE WHEN json_type(t.dialog,'$.resourceCount')='integer' AND json_extract(t.dialog,'$.resourceCount') BETWEEN 0 AND 2147483647 THEN json_extract(t.dialog,'$.resourceCount') END,
      (SELECT count(*)=1 AND coalesce(min(lo),0)=1 FROM catalog_ranges WHERE scope=g.id),
      p.paused,p.preferred,p.globally_paused,p.index_paused,t.permission<>'allowed',
      EXISTS(SELECT 1 FROM platform_wait WHERE account=?1 AND until_time>unixepoch()),
      EXISTS(SELECT 1 FROM access_checks a WHERE a.account=t.account AND a.peer=t.peer AND a.revision=t.revision AND a.generation=?3 AND a.retry>unixepoch())
    FROM tracked_groups t JOIN sync_policy p USING(account,peer) LEFT JOIN catalog_groups g USING(account,peer)
    LEFT JOIN covers ON covers.id=g.id WHERE t.account=?1 ORDER BY t.pinned DESC,t.sort_key,t.peer")?;
    let rows = q.query_map(params![s.account, key(s), s.generation], |r| {
        let indexed: i64 = r.get(2)?;
        let complete: bool = r.get(5)?;
        let total = if complete {
            Some(indexed)
        } else {
            r.get::<_, Option<i64>>(4)?.filter(|n| *n >= indexed)
        };
        let paused = r.get(6)?;
        let mut reasons = Vec::new();
        for (blocked, reason) in [
            (paused, "本群已暂停"),
            (r.get(8)?, "全部已暂停"),
            (r.get(10)?, "访问权限受限"),
            (r.get(11)?, "平台冷却中"),
            (r.get(12)?, "等待访问重试"),
            (r.get(9)?, "订阅索引已暂停"),
        ] {
            if blocked {
                reasons.push(reason);
            }
        }
        let stage = match indexed {
            _ if complete => "complete",
            0 => "pending",
            1..=23 => "first",
            24..=99 => "safe",
            _ => "history",
        };
        Ok(Group {
            peer: r.get::<_, i64>(0)?.to_string(),
            name: r.get(1)?,
            indexed,
            covers: r.get(3)?,
            total,
            estimate: !complete && total.is_some(),
            stage,
            paused,
            reason: reasons.first().copied(),
            reasons,
            priority: r.get(7)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
