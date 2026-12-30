use super::*;

impl Dispatcher {
    pub(super) fn fits(&self, r: Request) -> bool {
        let (total, info, front, idle) = match self.level {
            0 => (2, 1, 2, 1),
            1 => (3, 2, 3, 1),
            _ => (4, 3, 4, 2),
        };
        // The engine admits four reads. Slow old WebView ranges can occupy
        // both adaptive lanes; let a new seek use the remaining physical slots.
        if r.work == Work::Playback {
            return self.active.len() + self.direct.running() < 4;
        }
        if self.active.len() + self.direct.running() >= total {
            return false;
        }
        if r.work == Work::Interact {
            return true;
        }
        if r.work.cover() {
            return self
                .occupants()
                .filter(|l| l.work.cover() && l.work.idle() == r.work.idle())
                .count()
                < if r.work.idle() { idle } else { front };
        }
        let mut used = 0;
        for l in self.occupants() {
            if !l.work.cover() && !matches!(l.work, Work::Interact | Work::Playback) {
                if l.peer == r.peer {
                    return false;
                }
                used += 1;
            }
        }
        used < info
    }
    pub(super) fn slow(&mut self) {
        self.level = 0;
        self.fast = 0;
    }
    fn observe(&mut self, l: &Lease, bytes: u64, now: Instant) {
        self.sample(bytes, now.saturating_duration_since(l.started));
    }
    pub(super) fn sample(&mut self, bytes: u64, elapsed: Duration) {
        let rate = bytes.saturating_mul(1000) / (elapsed.as_millis().max(1) as u64);
        if elapsed >= Duration::from_secs(2) || (bytes > 0 && rate < 32 * 1024) {
            self.slow();
        } else if elapsed <= Duration::from_millis(500) && rate >= 256 * 1024 {
            self.fast += 1;
            if self.fast == 3 {
                self.level = (self.level + 1).min(2);
                self.fast = 0;
            }
        } else {
            self.fast = 0;
        }
    }
    fn release(&mut self, l: &Lease) -> Result<()> {
        let i = self
            .active
            .iter()
            .position(|a| {
                a.id == l.id
                    && a.ticket == l.ticket
                    && a.generation == l.generation
                    && a.request == l.request
            })
            .ok_or(Error::StalePage)?;
        self.direct.wake.notify_all();
        if self.active.remove(i).cancelled {
            return Err(Error::StalePage);
        }
        Ok(())
    }
    /// End a physically stopped worker; never report it as successful.
    pub fn abandon(&mut self, l: &Lease) {
        let _ = self.release(l);
    }
    /// A late platform wait remains authoritative, even after cancellation.
    pub fn failed(&mut self, db: &Store, l: &Lease, wait: Option<u32>, now: Instant) -> Result<()> {
        let released = self.release(l);
        if let Some(seconds) = wait {
            db.scan_wait(l.ticket.account, seconds)?;
        }
        released?;
        self.check_index(db, l)?;
        self.slow();
        if wait.is_none() {
            let peer = l.request.peer;
            let n = self.retry.get(&peer).map_or(0, |(_, n)| (n + 1).min(6));
            self.retry
                .insert(peer, (now + Duration::from_secs(1 << n), n));
        }
        self.push(l.request);
        Ok(())
    }
}

impl Dispatcher {
    fn check_index(&mut self, db: &Store, l: &Lease) -> Result<()> {
        if l.work().idle() && db.index_paused(l.ticket.account, l.ticket.peer)? {
            self.cancel_idle(l.ticket.account, l.ticket.peer);
            return Err(Error::StalePage);
        }
        Ok(())
    }
    fn validate(&mut self, db: &Store, l: &Lease) -> Result<()> {
        self.release(l)?;
        let view = db.tracking(l.ticket.account)?;
        if view.generation != l.generation
            || !view.groups.iter().any(|g| {
                g.peer == l.ticket.peer.to_string()
                    && g.revision == l.request.revision
                    && !g.removed
                    && g.permission == "allowed"
                    && (l.work() != Work::Discovery || g.subscribed)
            })
        {
            return Err(Error::StalePage);
        }
        self.check_index(db, l)
    }
    /// Only for actual non-page results; caller applies the returned permission
    /// under SHARED. A changed directory invalidates even independent covers.
    pub fn finish(&mut self, db: &Store, l: &Lease, bytes: u64, now: Instant) -> Result<()> {
        self.validate(db, l)?;
        if l.work().paging()
            || db.catalog_ticket(l.ticket.account, l.ticket.peer)?.epoch != l.ticket.epoch
        {
            return Err(Error::StalePage);
        }
        self.observe(l, bytes, now);
        Ok(())
    }
    /// Use a dedicated Store for this worker. The connection-local guard runs
    /// inside catalog_commit_preview's transaction, including for empty scans;
    /// it closes the check/write race without changing the catalog schema.
    pub fn commit(
        &mut self,
        db: &Store,
        l: &Lease,
        page: Page,
        rows: Vec<serde_json::Value>,
        bytes: u64,
        now: Instant,
    ) -> Result<Ticket> {
        self.validate(db, l)?;
        if !l.work().paging() || page.cursor != l.cursor {
            return Err(Error::StalePage);
        }
        let (account, peer, generation, revision) = (
            l.ticket.account,
            l.ticket.peer,
            l.generation,
            l.request.revision,
        );
        // IPC toggles revoke this peer's P5 under SHARED (including ABA).
        // Also fence an independent writer at the final catalog update.
        let idle = i32::from(l.work().idle());
        db.call(move|c|{
            c.execute_batch(&format!("CREATE TEMP TRIGGER dispatch_grant BEFORE UPDATE OF revision ON main.catalog_groups
                WHEN OLD.account={account} AND OLD.peer={peer} AND (NOT EXISTS(
                SELECT 1 FROM tracked_groups,login_generation WHERE account={account} AND peer={peer} AND generation={generation} AND revision={revision} AND removed_at IS NULL AND permission='allowed')
                OR ({idle}=1 AND EXISTS(SELECT 1 FROM discovery_state d JOIN tracking_grants g USING(account,peer)
                    WHERE d.account={account} AND d.peer={peer} AND d.index_paused=1 AND g.enabled=1 AND g.revision=d.grant_revision)))
                BEGIN SELECT RAISE(ABORT,'stale dispatch'); END;"))?;
            Ok(())
        })?;
        let result = db.catalog_commit_preview(l.ticket, page, rows);
        db.call(|c| {
            c.execute_batch("DROP TRIGGER temp.dispatch_grant")?;
            Ok(())
        })?;
        let next = result?;
        self.retry.remove(&peer);
        self.observe(l, bytes, now);
        if l.work() == Work::SyncAll && db.catalog_progress(next)?.next.is_some() {
            self.push(l.request);
        }
        Ok(next)
    }
}
