//! Short-lived foreground work and supplemental warm reads share the physical
//! budget with history leases. Acquire before METADATA or SESSION. Never wait
//! for a second lane while holding either lock, or while owning a first lane.
use super::*;
use crate::links::cadence;
use std::sync::{Arc, Condvar, atomic::AtomicBool};

type Outcome<T> = std::result::Result<T, &'static str>;
const OFF: &str = "调度器不可用";
const STALE: &str = "预热请求已失效";

#[derive(Default)]
pub(super) struct Lanes {
    pub(super) wake: Arc<Condvar>,
    waiters: Vec<(u64, Request)>,
    busy: Vec<Running>,
}
struct Running {
    id: u64,
    request: Request,
    cancelled: Arc<AtomicBool>,
}
impl Lanes {
    pub(super) fn running(&self) -> usize {
        self.busy.len()
    }
    pub(super) fn revoke(&mut self, matches: &impl Fn(Request) -> bool) {
        // Foreground jobs have their own token and scope checks. Their
        // lifetime does not depend on the idle planner being mounted.
        for item in &mut self.busy {
            if item.request.work.idle() && matches(item.request) {
                item.cancelled.store(true, Ordering::Release);
            }
        }
    }
}
impl Dispatcher {
    pub(crate) fn revoke_disabled_idle(&mut self) {
        self.revoke(|r| r.work.idle() && !warm_gate(r.work)());
    }
    pub(crate) fn cancel_idle(&mut self, account: i64, peer: i64) {
        if self.scope.is_some_and(|(id, _)| id == account) {
            self.revoke(|r| r.peer == peer && r.work.idle());
        }
    }
    pub(super) fn occupants(&self) -> impl Iterator<Item = Request> + '_ {
        self.active
            .iter()
            .map(|l| l.request)
            .chain(self.direct.busy.iter().map(|l| l.request))
    }
    pub(super) fn direct_precedes(&self, priority: Priority) -> bool {
        self.direct
            .waiters
            .iter()
            .any(|(_, r)| r.work.priority() < priority && self.fits(*r))
    }
    fn turn(&self, id: u64, r: Request) -> bool {
        self.fits(r)
            && !self.direct.waiters.iter().any(|(other, q)| {
                (q.work.priority(), *other) < (r.work.priority(), id) && self.fits(*q)
            })
    }
}

#[must_use]
pub(crate) struct Permit<'a> {
    shared: &'a Mutex<Dispatcher>,
    id: u64,
    started: Instant,
    sample: Option<Option<u64>>,
    cover_epoch: u64,
    transfer_elapsed: Option<Duration>,
    cancelled: Arc<AtomicBool>,
    work: Work,
    idle_scope: Option<(i64, i64)>,
    gate: Option<fn() -> bool>,
}
impl Permit<'_> {
    /// Cache writers must never reacquire SHARED under the cache operation lock.
    pub(crate) fn cancellation(&self) -> Arc<AtomicBool> {
        self.cancelled.clone()
    }
    /// Only used after dropping METADATA. A dialog snapshot is charged on
    /// receipt; wait for that debt before issuing the separate media request.
    pub(crate) fn before_send(&self, check: impl Fn() -> Outcome<()>) -> Outcome<()> {
        if self.work.idle() {
            loop {
                if self.cancelled.load(Ordering::Acquire) || self.gate.is_some_and(|allow| !allow())
                {
                    return Err(STALE);
                }
                {
                    let d = self.shared.lock().map_err(|_| OFF)?;
                    let now = Instant::now();
                    if !d.idle(now) || !d.idle_enabled(now) {
                        return Err(STALE);
                    }
                    if d.idle_transfer_ready(self.work, now) {
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        self.current(check)
    }
    pub(crate) fn begin_transfer(&mut self) {
        self.started = Instant::now();
    }
    pub(crate) fn end_transfer(&mut self) {
        self.transfer_elapsed = Some(self.started.elapsed());
    }
    pub(crate) fn success(&mut self, bytes: u64) {
        self.sample = Some(Some(bytes));
    }
    pub(crate) fn failed(&mut self) {
        self.sample = Some(None);
    }
    // Only for short, local commits. Never perform transport I/O here.
    pub(crate) fn current<T>(&self, apply: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
        let d = self.shared.lock().map_err(|_| OFF)?;
        if self.gate.is_some_and(|allow| !allow())
            || !d
                .direct
                .busy
                .iter()
                .any(|l| l.id == self.id && !l.cancelled.load(Ordering::Acquire))
        {
            return Err(STALE);
        }
        apply()
    }
}
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut d = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = d.direct.busy.iter().position(|l| l.id == self.id) {
            let ended = d.direct.busy.swap_remove(i);
            if matches!(ended.request.work, Work::IdleCover(_))
                && let Some((account, generation)) = self.idle_scope
                && let Some(Some(bytes)) = self.sample
            {
                d.idle_cover_payload(account, generation, bytes, Instant::now());
            }
            if !ended.cancelled.load(Ordering::Acquire) {
                match self.sample {
                    Some(sample) if self.work == Work::PreparedCover => {
                        if self.cover_epoch == d.cover_epoch {
                            let elapsed = self
                                .transfer_elapsed
                                .unwrap_or_else(|| self.started.elapsed());
                            d.sample_cover(sample, elapsed);
                        }
                    }
                    Some(Some(bytes)) => d.sample(bytes, self.started.elapsed()),
                    Some(None) => d.slow(),
                    None => (),
                }
            }
            d.direct.wake.notify_all();
        }
    }
}

fn acquire(
    shared: &Mutex<Dispatcher>,
    request: Request,
    wait: bool,
    idle_scope: Option<(i64, i64)>,
) -> Outcome<Option<Permit<'_>>> {
    let id = NEXT_LEASE.fetch_add(1, Ordering::Relaxed);
    let mut d = shared.lock().map_err(|_| OFF)?;
    if request.work.idle()
        && (wait
            || idle_scope.is_none()
            || d.scope != idle_scope
            || !d.idle(Instant::now())
            || d.waiting(request.peer, Instant::now()))
    {
        return Err(STALE);
    }
    if matches!(request.work, Work::Interact | Work::Playback) {
        d.activity(Instant::now())
    }
    if request.work.idle() && !d.idle_admissible(request.work, Instant::now()) {
        return Err(STALE);
    }
    if !d.turn(id, request) {
        if !wait {
            return Ok(None);
        }
        let wake = d.direct.wake.clone();
        d.direct.waiters.push((id, request));
        while !d.turn(id, request) {
            d = wake.wait(d).map_err(|_| OFF)?;
        }
        d.direct.waiters.retain(|(n, _)| *n != id);
    }
    if request.work.idle() {
        d.note_idle(Instant::now());
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    d.direct.busy.push(Running {
        id,
        request,
        cancelled: cancelled.clone(),
    });
    Ok(Some(Permit {
        shared,
        id,
        started: Instant::now(),
        sample: None,
        cover_epoch: d.cover_epoch,
        transfer_elapsed: None,
        cancelled,
        work: request.work,
        idle_scope,
        gate: None,
    }))
}

pub(crate) fn direct(peer: i64, work: Work) -> Outcome<Permit<'static>> {
    acquire(
        &SHARED,
        Request {
            peer,
            work,
            revision: 0,
        },
        true,
        None,
    )?
    .ok_or(OFF)
}
// Optional extra batch slots are opportunistic; falling back to the original
// lane avoids hold-and-wait deadlocks and never amplifies the configured peak.
pub(crate) fn try_direct(peer: i64, work: Work) -> Outcome<Option<Permit<'static>>> {
    acquire(
        &SHARED,
        Request {
            peer,
            work,
            revision: 0,
        },
        false,
        None,
    )
}
fn warm_gate(work: Work) -> fn() -> bool {
    match work {
        Work::IdleCover(_) => cadence::cover_allowed,
        _ => cadence::index_allowed,
    }
}

pub(crate) fn warm(db: &Store, account: i64, peer: i64, work: Work) -> Outcome<Permit<'static>> {
    let gate = warm_gate(work);
    if !work.idle() || !gate() {
        return Err(STALE);
    }
    let view = db.tracking(account).map_err(|_| STALE)?;
    let row = view
        .groups
        .iter()
        .find(|r| r.peer == peer.to_string() && !r.removed && r.permission == "allowed")
        .ok_or(STALE)?;
    let mut permit = acquire(
        &SHARED,
        Request {
            peer,
            work,
            revision: row.revision,
        },
        false,
        Some((account, view.generation)),
    )?
    .ok_or(STALE)?;
    // Recheck under the same lock used by sync_control to revoke leases.
    // A pause between tracking() and acquire() must not escape cancellation.
    permit.gate = Some(gate);
    permit.current(|| {
        if db.cooling(account).map_err(|_| STALE)?
            || db.sync_paused(account, peer).map_err(|_| STALE)?
            || db.index_paused(account, peer).map_err(|_| STALE)?
            || !gate()
        {
            return Err(STALE);
        }
        Ok(())
    })?;
    Ok(permit)
}

#[cfg(test)]
mod tests;

#[test]
fn cadence_gate_rechecked_after_admission_before_send_and_commit() {
    let at = Instant::now() - Duration::from_secs(61);
    let mut d = Dispatcher::new(at);
    d.scope = Some((1, 2));
    let shared = Mutex::new(d);
    for work in [Work::First, Work::IdleCover(0)] {
        let request = Request {
            peer: -1,
            revision: 1,
            work,
        };
        let mut permit = acquire(&shared, request, false, Some((1, 2)))
            .unwrap()
            .unwrap();
        // No native clock has been started in the fixture; the production
        // warm gate must fail closed even in a test build.
        permit.gate = Some(warm_gate(work));
        assert_eq!(permit.before_send(|| panic!("late send")), Err(STALE));
        assert_eq!(permit.current::<()>(|| panic!("late commit")), Err(STALE));
        shared.lock().unwrap().revoke_disabled_idle();
        assert!(permit.cancellation().load(Ordering::Acquire));
        drop(permit);
        assert_eq!(shared.lock().unwrap().occupants().count(), 0);
    }
}
