use super::{Focus, Group, Scope};
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct Clock {
    scope: Option<Scope>,
    jobs: VecDeque<Job>,
    last_focus: Option<Focus>,
}
struct Job {
    group: Group,
    due: u64,
    retry: u64,
    failures: u32,
    manual: bool,
    head_again: bool,
    opening: bool,
}
#[derive(Clone, Debug)]
pub(super) struct Request {
    pub group: Group,
    pub focus: Option<Focus>,
    pub manual: bool,
    pub opening: bool,
}
impl Clock {
    pub fn sync(&mut self, scope: Scope, groups: Vec<Group>, focus: Option<Focus>) {
        if self.scope != Some(scope) {
            *self = Self {
                scope: Some(scope),
                ..Default::default()
            };
        }
        let mut existing = std::collections::HashMap::new();
        for group in groups {
            let current = focus
                .as_ref()
                .is_some_and(|f| f.peer == group.peer && f.visit.is_some() == group.removed);
            if current || (!group.removed && (group.grant.is_some() || !group.index_paused)) {
                existing.insert(group.peer, group);
            }
        }
        self.jobs.retain_mut(|j| {
            let Some(g) = existing.get(&j.group.peer) else {
                return false;
            };
            if (j.group.revision, j.group.grant, j.group.removed)
                != (g.revision, g.grant, g.removed)
            {
                return false;
            }
            j.group = *g;
            existing.remove(&j.group.peer);
            true
        });
        let mut added = existing.into_values().collect::<Vec<_>>();
        added.sort_by_key(|g| g.peer);
        for group in added {
            self.jobs.push_back(Job {
                group,
                due: 0,
                retry: 0,
                failures: 0,
                manual: false,
                head_again: group.gap,
                opening: false,
            });
        }
        for j in &mut self.jobs {
            if let Some(f) = focus
                .as_ref()
                .filter(|f| f.peer == j.group.peer && f.visit.is_some() == j.group.removed)
            {
                if self.last_focus.as_ref() != Some(f) {
                    j.opening = true;
                    j.manual = f.manual;
                    j.due = 0;
                    if f.manual {
                        j.retry = 0;
                    }
                }
            } else {
                if self
                    .last_focus
                    .as_ref()
                    .is_some_and(|f| f.peer == j.group.peer)
                    && j.group.grant.is_none()
                    && j.due > 0
                {
                    j.due = j.due.saturating_add(240_000);
                }
                j.opening = false;
                j.manual = false;
            }
        }
        self.last_focus = focus;
    }
    pub fn hint(&mut self, peer: i64) {
        if let Some(j) = self
            .jobs
            .iter_mut()
            .find(|j| j.group.peer == peer && j.group.grant.is_some())
        {
            j.due = 0;
            j.head_again |= j.group.gap;
        }
    }
    pub fn next(&self, now: u64, cooling: bool, running: bool, index: bool) -> Option<Request> {
        if cooling || !running {
            return None;
        }
        let (job, focus) = self
            .jobs
            .iter()
            .filter_map(|j| {
                let focus = self
                    .last_focus
                    .as_ref()
                    .filter(|f| f.peer == j.group.peer && f.visit.is_some() == j.group.removed);
                (j.due <= now
                    && j.retry <= now
                    && ((j.opening && focus.is_some())
                        || j.group.grant.is_some()
                        || index && !j.group.index_paused))
                    .then_some((j, focus))
            })
            .min_by_key(|(j, _)| (!j.manual, !j.opening))?;
        Some(Request {
            group: job.group,
            focus: focus.cloned(),
            manual: job.manual,
            opening: job.opening,
        })
    }
    pub fn finish(&mut self, req: &Request, now: u64, result: super::Result<Option<bool>>) {
        let Some(i) = self
            .jobs
            .iter()
            .position(|j| j.group.peer == req.group.peer)
        else {
            return;
        };
        let mut j = self.jobs.remove(i).unwrap();
        if let Ok(None) = result {
            // another same-group reader or all lanes busy
            j.retry = now + 500;
        } else {
            j.manual = false;
            j.opening = false;
            match result {
                Ok(Some(more)) => {
                    j.failures = 0;
                    j.retry = 0;
                    j.due = if more || j.head_again {
                        0
                    } else if req.focus.is_some() || req.group.grant.is_some() {
                        now + 60_000
                    } else {
                        now + 300_000
                    };
                    if !more {
                        j.head_again = false;
                    }
                }
                Err(_) => {
                    j.retry = now + (15_000u64 << j.failures.min(5)).min(300_000);
                    j.failures = j.failures.saturating_add(1);
                }
                Ok(None) => unreachable!(),
            }
        }
        self.jobs.push_back(j);
    }
}
