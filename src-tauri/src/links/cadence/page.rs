//! Serialize a head with all other readers of that peer, then re-check the
//! receipt. No wire payload or download plan survives the request.
use super::{clock::Request, *};
use crate::{
    links::{access, browse, discovery, history::Candidate, intake},
    storage::{catalog::Ticket, discovery::Fence, dispatch::Work, volume},
};
use serde_json::{Value, json};

#[derive(Clone)]
struct Receipt {
    scope: Scope,
    group: Group,
    visit: Option<String>,
    completed: Instant,
    indexed: bool,
    more: bool,
}
static RECEIPTS: Mutex<Vec<Receipt>> = Mutex::new(Vec::new());
impl Receipt {
    fn matches(&self, s: Scope, r: &Request, started: Instant) -> bool {
        self.scope == s
            && self.indexed
            && self.group.peer == r.group.peer
            && self.group.revision == r.group.revision
            && self.group.grant == r.group.grant
            && self.group.removed == r.group.removed
            && self.visit == r.focus.as_ref().and_then(|f| f.visit.clone())
            && (self.completed >= started
                || (!r.manual && r.opening && self.completed.elapsed() < Duration::from_secs(30)))
    }
}

// A selected peer is not a permanent foreground exemption. Only its opening
// head is explicit; periodic checks and secondary review/count reads are not.
fn explicit(r: &Request) -> bool {
    r.opening && r.focus.is_some()
}

pub(super) fn automatic_index(db: &Store, account: i64, g: Group, enabled: bool) -> Result<bool> {
    Ok(enabled
        && !g.index_paused
        && !db.sync_paused(account, g.peer).map_err(|_| STALE)?
        && !db.index_paused(account, g.peer).map_err(|_| STALE)?)
}

fn guard(app: &AppHandle, state: &Snapshot, r: &Request, fence: Option<Fence>) -> Result<()> {
    let s = state.scope;
    let g = r.group;
    if !running() || (r.focus.is_some() && focus(s) != r.focus) || (r.focus.is_none() && g.removed)
    {
        return Err(STALE);
    }
    let (db, user, root) = download::context(app)?;
    if !Arc::ptr_eq(&db, &state.db) || user != s.account || root != state.root {
        return Err(STALE);
    }
    let path = Path::new(&root).canonicalize().map_err(|_| STALE)?;
    crate::links::idle::check_context(&db, user, s.generation, s.port, &path)?;
    let visit = r.focus.as_ref().and_then(|f| f.visit.as_deref());
    if !explicit(r) && fence.is_none() && !automatic_index(&db, user, g, index_allowed())? {
        return Err(STALE);
    }
    if db.browse_scope(user, g.peer, visit, r.focus.is_none() && fence.is_none())?
        != (s.generation, g.revision, s.epoch)
    {
        return Err(STALE);
    }
    if db.cooling(user).map_err(|_| STALE)? {
        return Err("平台等待尚未结束");
    }
    if let Some(f) = fence {
        db.call(move |db| f.check(db)).map_err(|_| STALE)?;
    }
    access::guard(&db, user, &g.peer.to_string())?;
    if !running() || (!explicit(r) && fence.is_none() && !index_allowed()) {
        return Err(STALE);
    }
    Ok(())
}

// A descending subscription page may coincide with a browsing head or a
// catalog gap. An unrelated historical cursor must never advance either.
pub(super) fn commit_index(
    db: &Store,
    t: Ticket,
    raw: Value,
    cursor: Option<i32>,
) -> Result<(Ticket, usize)> {
    let p = db.catalog_progress(t).map_err(|_| STALE)?;
    if cursor.is_some() && (p.gaps.is_empty() || cursor != p.next.and_then(|n| n.checked_add(1))) {
        return Ok((t, 0));
    }
    let Some((page, rows)) = intake::scanned_page(t, raw, cursor)? else {
        return Ok((t, 0));
    };
    if cursor.is_none() && p.covered.first().is_some_and(|s| s.hi > page.scanned.hi) {
        return Ok((t, 0));
    }
    let count = rows.len();
    let ticket = db
        .catalog_commit_preview(t, page, rows)
        .map_err(|_| STALE)?;
    Ok((ticket, count))
}
fn fetch(app: &AppHandle, state: &Snapshot, r: &Request, front: bool) -> Result<Option<Receipt>> {
    if !running() {
        return Err(STALE);
    }
    let started = Instant::now();
    let s = state.scope;
    let db = &state.db;
    let g = r.group;
    let peer = g.peer.to_string();
    let work = if r.opening || front {
        Work::Screen
    } else if g.grant.is_some() {
        Work::Discovery
    } else {
        Work::Updates
    };
    let mut permit = if front {
        dispatch::direct(g.peer, work)?
    } else {
        let Some(slot) = dispatch::try_direct(g.peer, work)? else {
            return Ok(None);
        };
        slot
    };
    let fence = if let Some(grant) = g.grant {
        let f = db.discovery_fence(s.account, g.peer).map_err(|_| STALE)?;
        if !f.active() || (f.generation, f.grant, f.epoch) != (s.generation, grant, s.epoch) {
            return Err(STALE);
        }
        Some(f)
    } else {
        None
    };
    let check = || guard(app, state, r, fence);
    check()?;
    if r.opening
        && let Some(hit) = RECEIPTS
            .lock()
            .map_err(|_| STALE)?
            .iter()
            .find(|h| h.matches(s, r, started))
            .cloned()
    {
        return Ok(Some(hit));
    }
    const RESERVE: u64 = 8 * 1024 * 1024;
    let (disk, _) = volume::Lease::acquire(
        db,
        &crate::workspace::data_dir(app)?.join("tasks.db"),
        RESERVE,
    )?;
    let ticket = db.catalog_ticket(s.account, g.peer).map_err(|_| STALE)?;
    if ticket.epoch != s.epoch {
        return Err(STALE);
    }
    // Opening the current group checks the head even during a long outage
    // catch-up, but never feeds this head to a non-head discovery fence.
    let cursor = if r.opening {
        None
    } else {
        fence.and_then(|f| f.cursor)
    };
    let request = Candidate::new(cursor)?.request(&peer);
    let receipt = browse::with_checked_desktop_worker(app, s.proxy(), check, |worker, owner| {
        if owner != s.account as u64 {
            return Err(STALE);
        }
        access::checked_group(worker, db, s.account, &peer, check, |_| {})?;
        check()?;
        let raw = access::history(worker, db, s.account, &peer, request)
            .inspect_err(|_| permit.failed())?;
        permit.success(serde_json::to_vec(&raw).map_err(|_| STALE)?.len() as u64);
        check()?;
        disk.check(db, RESERVE)?;
        // Serialize the last pause check and local catalog write with sync_control.
        // A valid discovery fence can still advance without changing the index.
        let indexed_ticket = permit.current(|| {
            if !explicit(r) && !automatic_index(db, s.account, g, index_allowed())? {
                return Ok(None);
            }
            if !running() {
                return Err(STALE);
            }
            commit_index(db, ticket, raw.clone(), cursor).map(|(t, _)| Some(t))
        })?;
        let indexed = indexed_ticket.is_some();
        if let Some(mut ticket) = indexed_ticket {
            if r.opening && !g.removed && automatic_index(db, s.account, g, index_allowed())? {
                check()?;
                ticket = intake::review_history(db, ticket, s.generation, g.revision, |req| {
                    check()?;
                    if !automatic_index(db, s.account, g, index_allowed())? {
                        return Err(STALE);
                    }
                    let reply = browse::read(app, worker, req)?;
                    check()?;
                    if !automatic_index(db, s.account, g, index_allowed())? {
                        return Err(STALE);
                    }
                    Ok(reply)
                })?;
                check()?;
                if automatic_index(db, s.account, g, index_allowed())? {
                    intake::count_hint(db, ticket, s.generation, g.revision, worker)?;
                }
            }
        }
        check()?;
        let more = match fence {
            Some(f) if f.cursor == cursor => discovery::commit(db, f, raw)?,
            Some(_) => true,
            None => false,
        };
        if r.opening || front {
            // Keep only the authenticated transport between the opening read
            // and the first cover batch. It is not permission evidence.
            browse::retain_browse(worker, owner, Path::new(&state.root), &s.proxy());
        }
        Ok(Receipt {
            scope: s,
            group: g,
            visit: r.focus.as_ref().and_then(|f| f.visit.clone()),
            completed: Instant::now(),
            indexed,
            more,
        })
    })?;
    if cursor.is_none() {
        let mut receipts = RECEIPTS.lock().map_err(|_| STALE)?;
        if !running() {
            return Err(STALE);
        }
        receipts.retain(|h| {
            h.scope == s
                && h.group.peer != g.peer
                && h.completed.elapsed() < Duration::from_secs(30)
        });
        receipts.push(receipt.clone());
    }
    Ok(Some(receipt))
}
pub(super) fn run(app: &AppHandle, state: &Snapshot, r: &Request) -> Result<Option<bool>> {
    fetch(app, state, r, false).map(|v| v.map(|h| h.more))
}
pub(super) fn head(
    app: AppHandle,
    peer: String,
    proxy: String,
    visit: Option<String>,
    force: bool,
) -> Result<Value> {
    let state = snapshot(&app)?;
    if state.cooling {
        return Err("平台等待尚未结束");
    }
    let s = state.scope;
    let current = focus(s)
        .filter(|f| f.peer.to_string() == peer && f.visit == visit)
        .ok_or(STALE)?;
    if crate::proxy::endpoint(&proxy)?.port() != s.port {
        return Err(STALE);
    }
    let group = *state
        .groups
        .iter()
        .find(|g| g.peer == current.peer && g.removed == visit.is_some())
        .ok_or(STALE)?;
    let r = Request {
        group,
        focus: Some(current),
        manual: force,
        opening: true,
    };
    fetch(&app, &state, &r, true)?.ok_or(STALE)?;
    WAKE.notify_one();
    let ticket = state
        .db
        .catalog_ticket(s.account, group.peer)
        .map_err(|_| STALE)?;
    guard(&app, &state, &r, None)?;
    let mut preview = state.db.feed_page(ticket, None, 100).map_err(|_| STALE)?;
    preview["root"] = json!(state.root);
    Ok(preview)
}

#[test]
fn a1_receipt_only_shares_verified_heads_in_scope() {
    use super::tests::{S, focused, group};
    let t = Instant::now();
    let mut hit = Receipt {
        scope: S,
        group: group(-1),
        visit: None,
        completed: t,
        indexed: true,
        more: false,
    };
    let mut request = Request {
        group: hit.group,
        focus: Some(focused(-1)),
        manual: false,
        opening: true,
    };
    let later = t + Duration::from_millis(1);
    assert!(hit.matches(S, &request, later));
    request.manual = true;
    assert!(!hit.matches(S, &request, later));
    assert!(hit.matches(S, &request, t));
    assert!(!hit.matches(Scope { epoch: 2, ..S }, &request, t));
    request.group.revision += 1;
    assert!(!hit.matches(S, &request, t));
    request.group = hit.group;
    hit.indexed = false;
    assert!(!hit.matches(S, &request, t));
    hit.indexed = true;
    hit.visit = Some("retired".into());
    assert!(!hit.matches(S, &request, t));
    println!(
        "FIXTURE A1 verified short reopen merged=1 in-flight manual merged=1 completed manual merged=0 stale epoch/revision/visit and unindexed rejected"
    );
}
