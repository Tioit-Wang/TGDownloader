use super::super::tracking::{Relation, Snapshot};
use super::*;
use std::collections::HashSet;

#[derive(Default)]
struct Policy {
    idle: HashSet<i64>,
    sync: HashSet<i64>,
    preferred: Option<i64>,
}
fn sync_work(work: Work) -> bool {
    work.idle() || matches!(work, Work::SyncAll | Work::Water)
}
impl Policy {
    fn blocked(&self, peer: i64, work: Work) -> bool {
        (work.idle() && self.idle.contains(&peer)) || (sync_work(work) && self.sync.contains(&peer))
    }
    fn preferred(&self, r: &Request) -> bool {
        self.preferred == Some(r.peer) && r.work.paging() && sync_work(r.work)
    }
}
fn policy(db: &Store, account: i64) -> Result<Policy> {
    db.call(move |c| {
        let mut q = c.prepare_cached("SELECT peer, paused OR globally_paused, index_paused, preferred FROM sync_policy WHERE account=?")?;
        let mut rows=q.query([account])?;
        let mut p=Policy::default();
        while let Some(r)=rows.next()? {
            let peer=r.get(0)?;
            if r.get(1)? { p.sync.insert(peer); }
            if r.get(2)? { p.idle.insert(peer); }
            if r.get(3)? { p.preferred=Some(peer); }
        }
        Ok(p)
    })
}

fn allowed(g: &Relation, work: Work) -> bool {
    !g.removed && g.permission == "allowed" && (work != Work::Discovery || g.subscribed)
}
impl Dispatcher {
    pub(in crate::storage) fn pause_sync(&mut self, peer: Option<i64>) {
        self.revoke(|r| sync_work(r.work) && peer.is_none_or(|p| p == r.peer));
    }
    fn refresh(&mut self, db: &Store, account: i64, generation: i64) -> Result<(Snapshot, Policy)> {
        let view = db.tracking(account)?;
        if generation != view.generation {
            return Err(Error::WrongAccount);
        }
        if self.scope != Some((account, generation)) {
            self.configure(db.idle_bandwidth()?, Instant::now());
            self.revoke(|_| true);
            self.scope = Some((account, generation));
            self.last_peer = None;
            self.warning = None;
            self.retry.clear();
            self.level = 1;
            self.fast = 0;
            self.cover_window = COVER_START;
            self.cover_streak = 0;
            self.cover_epoch = self.cover_epoch.wrapping_add(1);
        }
        let paused = policy(db, account)?;
        self.revoke(|r| {
            paused.blocked(r.peer, r.work)
                || !view.groups.iter().any(|g| {
                    g.peer == r.peer.to_string() && g.revision == r.revision && allowed(g, r.work)
                })
        });
        Ok((view, paused))
    }
    pub fn signal(
        &mut self,
        db: &Store,
        account: i64,
        generation: i64,
        signal: Signal,
        now: Instant,
    ) -> Result<Status> {
        let changed = self.scope != Some((account, generation));
        let (view, paused) = self.refresh(db, account, generation)?;
        if changed || matches!(signal, Signal::Activity) {
            self.activity(now);
        }
        if matches!(signal, Signal::Stop) {
            self.revoke(|_| true);
            self.scope = None;
            return Ok(Status::default());
        }
        let cooling = db.cooling(account)?;
        if cooling {
            self.slow();
        }
        let idle = self.idle(now);
        if idle && !cooling && matches!(signal, Signal::Tick) && self.idle_enabled(now) {
            self.plan(db, account, view, &paused, now)?;
        }
        Ok(Status {
            idle,
            queued: self.queue.len(),
            running: self.active.len() + self.direct.running(),
            warning: self.warning.take(),
            cooling,
        })
    }
    // Idle targets are a baseline only. The viewport adapter supplies explicit
    // Screen/Water work for its measured visible item counts.
    fn plan(
        &mut self,
        db: &Store,
        account: i64,
        view: Snapshot,
        paused: &Policy,
        now: Instant,
    ) -> Result<()> {
        // Ranges coalesce on write: exactly one range starting at 1 is
        // complete. Read only the first 100 items for phase selection; the
        // selected worker still gets a fresh ticket and exact cursor at claim.
        let progress: HashMap<i64, (bool, i64)> = db.call(move |c| {
            let mut q = c.prepare_cached(
                "SELECT g.peer,
                 (SELECT count(*)=1 AND coalesce(min(lo),0)=1 FROM catalog_ranges WHERE scope=g.id),
                 (SELECT count(*) FROM (SELECT 1 FROM catalog_items WHERE scope=g.id LIMIT 100))
                 FROM catalog_groups g JOIN tracked_groups t USING(account,peer)
                 WHERE g.account=? AND t.removed_at IS NULL AND t.permission='allowed'",
            )?;
            Ok(
                q.query_map([account], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
                    .collect::<rusqlite::Result<_>>()?,
            )
        })?;
        let mut rows = vec![];
        for g in view.groups.iter().filter(|g| allowed(g, Work::History)) {
            let peer = g.peer.parse().map_err(|_| Error::StalePage)?;
            if paused.blocked(peer, Work::History) || self.waiting(peer, now) {
                continue;
            }
            if g.root_epoch == 0 {
                return Err(Error::StalePage);
            }
            let (complete, count) = progress.get(&peer).copied().unwrap_or_default();
            if complete {
                continue;
            }
            let work = if count < 24 {
                Work::First
            } else if count < 100 {
                Work::Safe
            } else {
                Work::History
            };
            rows.push(Request {
                peer,
                revision: g.revision,
                work,
            });
        }
        if let Some(pos) = rows.iter().position(|r| Some(r.peer) == self.last_peer) {
            rows.rotate_left(pos + 1);
        }
        self.queue.retain(|r| !r.work.idle() || !r.work.paging());
        for r in rows {
            self.push(r);
        }
        Ok(())
    }
    pub fn enqueue(
        &mut self,
        db: &Store,
        account: i64,
        generation: i64,
        peer: i64,
        work: Work,
        now: Instant,
    ) -> Result<()> {
        let changed = self.scope != Some((account, generation));
        let (view, paused) = self.refresh(db, account, generation)?;
        if paused.blocked(peer, work) {
            return Err(Error::StalePage);
        }
        let g = view
            .groups
            .iter()
            .find(|g| g.peer == peer.to_string() && allowed(g, work))
            .ok_or(Error::StalePage)?;
        if changed || work == Work::Interact {
            self.activity(now);
        }
        self.push(Request {
            peer,
            revision: g.revision,
            work,
        });
        Ok(())
    }
    pub(super) fn waiting(&self, peer: i64, now: Instant) -> bool {
        self.retry.get(&peer).is_some_and(|(until, _)| *until > now)
    }
    // A worker must check its current proxy, volume and resource-specific
    // permits in ready. No network or long-running work under SHARED.
    pub fn claim(
        &mut self,
        db: &Store,
        now: Instant,
        ready: impl Fn(i64, Work) -> bool,
    ) -> Result<Option<Lease>> {
        let Some((account, generation)) = self.scope else {
            return Ok(None);
        };
        let (_, policy) = self.refresh(db, account, generation)?;
        if db.cooling(account)? {
            self.slow();
            return Ok(None);
        }
        let retry = &self.retry;
        let eligible = |r: &Request| {
            !retry.get(&r.peer).is_some_and(|(until, _)| *until > now) && ready(r.peer, r.work)
        };
        // Advance eligible priority pages within P5 only. Never override
        // playback pressure, capacity, retry, or higher-priority work.
        let phase = |r: &Request, fits: bool| match r.work {
            _ if policy.preferred(r) && fits => -1,
            Work::First => 0,
            Work::Safe => 1,
            _ => 2,
        };
        let stage = self
            .queue
            .iter()
            .filter(|r| r.work.idle() && eligible(r))
            .chain(
                self.active
                    .iter()
                    .filter(|l| !l.cancelled && l.work().idle())
                    .map(|l| &l.request),
            )
            .map(|r| phase(r, self.fits(*r)))
            .min()
            .unwrap_or(2);
        while let Some((index, _)) = self
            .queue
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                eligible(r)
                    && (!r.work.idle()
                        || self.idle_admissible(r.work, now) && phase(r, true) == stage)
                    && self.fits(**r)
                    && !self.direct_precedes(r.work.priority())
            })
            .min_by_key(|(_, r)| {
                (
                    r.work.priority(),
                    !policy.preferred(r),
                    r.work.idle() && self.last_peer == Some(r.peer),
                )
            })
        {
            let r = self.queue[index];
            let ticket = db.catalog_ticket(account, r.peer)?;
            let mut cursor = None;
            if r.work.paging() {
                let p = db.catalog_progress(ticket)?;
                cursor = p.next;
                if cursor.is_none() && !p.covered.is_empty() {
                    self.queue.remove(index);
                    continue;
                }
            }
            if r.work.idle() && db.index_paused(account, r.peer)? {
                self.cancel_idle(account, r.peer);
                return Ok(None);
            }
            self.queue.remove(index);
            if r.work.idle() {
                self.last_peer = Some(r.peer);
                self.note_idle(now);
            }
            let lease = Lease {
                id: NEXT_LEASE.fetch_add(1, Ordering::Relaxed),
                request: r,
                generation,
                ticket,
                cursor,
                cancelled: false,
                started: now,
            };
            self.active.push(lease.clone());
            return Ok(Some(lease));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod fence;
