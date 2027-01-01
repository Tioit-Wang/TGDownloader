use super::*;
use crate::links::idle::meter::{Receipt, Source};
use crate::storage::playback::{Limit, Mode, Pressure, Sample, Streams};

use crate::storage::speed::{Scope as TrafficScope, WINDOW};

/// Inbound bytes/s over the last four seconds. Estimates never contribute
/// to measured rates. No IPC, cache reads, or budget padding in the latter.
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct IdleRates {
    pub(crate) history_rpc_bps: u64,
    pub(crate) dialogs_rpc_bps: u64,
    pub(crate) cover_payload_bps: u64,
    pub(crate) history_estimate_bps: u64,
    pub(crate) dialogs_estimate_bps: u64,
}

#[derive(Clone, Copy)]
enum Traffic {
    Metadata(Receipt),
    Cover(u64),
}

struct SampleBytes {
    at: Instant,
    scope: (i64, i64),
    traffic: Traffic,
}

#[derive(Default)]
pub(super) struct Bandwidth {
    streams: Streams,
    limit: Limit,
    last_info: Option<Instant>,
    samples: std::collections::VecDeque<SampleBytes>,
    // Post-charge unknown-length responses. In-flight responses share one
    // debt, never a fresh burst per peer; no credit accumulates while idle.
    debt: Option<(Instant, u128, u64)>,
}
impl Bandwidth {
    fn outstanding(&self, now: Instant) -> u128 {
        self.debt.map_or(0, |(at, byte_nanos, rate)| {
            byte_nanos.saturating_sub(now.saturating_duration_since(at).as_nanos() * rate as u128)
        })
    }
}
impl Dispatcher {
    pub(in crate::storage) fn bind_stream(
        &mut self,
        session: &str,
        scope: std::sync::Arc<TrafficScope>,
    ) {
        self.bandwidth.streams.bind(session, scope);
    }
    pub(in crate::storage) fn playing_in(&self, scope: &TrafficScope, now: Instant) -> bool {
        self.bandwidth.streams.playing_in(scope, now)
    }
    pub(in crate::storage) fn pressure(&self, now: Instant) -> Pressure {
        self.bandwidth.streams.pressure(now)
    }
    pub(in crate::storage) fn report(
        &mut self,
        sample: Sample,
        now: Instant,
    ) -> std::result::Result<(), &'static str> {
        self.bandwidth.streams.report(sample, now)?;
        if self.pressure(now) == Pressure::Protect {
            self.revoke(|r| r.work.idle());
        }
        Ok(())
    }
    pub(in crate::storage) fn configure(&mut self, limit: Limit, now: Instant) {
        if self.bandwidth.limit == limit {
            return;
        }
        self.bandwidth.limit = limit;
        if limit.mode == Mode::Off {
            self.revoke(|r| r.work.idle());
        } else {
            self.idle_bytes(0, now);
        }
    }
    fn idle_rate(&self) -> u64 {
        let limit = self.bandwidth.limit;
        match limit.mode {
            Mode::Unlimited | Mode::Off => 0,
            Mode::Custom => limit.kib as u64 * 1024,
            Mode::Auto => match self.level {
                0 => 64 * 1024,
                1 => 256 * 1024,
                _ => 1024 * 1024,
            },
        }
    }
    pub(crate) fn idle_metadata(
        &mut self,
        account: i64,
        generation: i64,
        receipt: Receipt,
        now: Instant,
    ) {
        self.idle_bytes(receipt.budget(), now);
        self.record_idle((account, generation), Traffic::Metadata(receipt), now);
    }

    pub(crate) fn idle_cover_payload(
        &mut self,
        account: i64,
        generation: i64,
        bytes: u64,
        now: Instant,
    ) {
        if bytes > 0 {
            self.idle_bytes(bytes, now);
            self.record_idle((account, generation), Traffic::Cover(bytes), now);
        }
    }

    fn record_idle(&mut self, scope: (i64, i64), traffic: Traffic, now: Instant) {
        // Charge late traffic to the shared physical budget, but never
        // publish it to the new account or session.
        if self.scope != Some(scope) {
            return;
        }
        let samples = &mut self.bandwidth.samples;
        while samples
            .front()
            .is_some_and(|s| now.saturating_duration_since(s.at) >= WINDOW)
        {
            samples.pop_front();
        }
        samples.push_back(SampleBytes {
            at: now,
            scope,
            traffic,
        });
    }

    pub(crate) fn idle_rates(&self, account: i64, generation: i64, now: Instant) -> IdleRates {
        let mut rates = IdleRates::default();
        if !self.matches_scope(account, generation) {
            return rates;
        }
        for sample in &self.bandwidth.samples {
            if sample.scope != (account, generation)
                || sample.at > now
                || now.duration_since(sample.at) >= WINDOW
            {
                continue;
            }
            let (sum, bytes) = match sample.traffic {
                Traffic::Cover(bytes) => (&mut rates.cover_payload_bps, bytes),
                Traffic::Metadata(r) => match (r.source, r.measured()) {
                    (Source::History, 0) => (&mut rates.history_estimate_bps, r.estimated()),
                    (Source::Dialogs, 0) => (&mut rates.dialogs_estimate_bps, r.estimated()),
                    (Source::History, bytes) => (&mut rates.history_rpc_bps, bytes),
                    (Source::Dialogs, bytes) => (&mut rates.dialogs_rpc_bps, bytes),
                },
            };
            *sum = sum.saturating_add(bytes);
        }
        rates.history_rpc_bps /= WINDOW.as_secs();
        rates.dialogs_rpc_bps /= WINDOW.as_secs();
        rates.cover_payload_bps /= WINDOW.as_secs();
        rates.history_estimate_bps /= WINDOW.as_secs();
        rates.dialogs_estimate_bps /= WINDOW.as_secs();
        rates
    }

    // Budget only: callers without provenance must never publish telemetry.
    pub(crate) fn idle_bytes(&mut self, bytes: u64, now: Instant) {
        let rate = self.idle_rate();
        let remaining = self.bandwidth.outstanding(now) + bytes as u128 * 1_000_000_000;
        self.bandwidth.debt = (rate != 0 && remaining != 0).then_some((now, remaining, rate));
    }
    pub(super) fn idle_enabled(&self, now: Instant) -> bool {
        self.bandwidth.limit.mode != Mode::Off && self.pressure(now) != Pressure::Protect
    }
    fn available(&self, now: Instant) -> bool {
        self.idle(now) && self.idle_enabled(now) && self.bandwidth.outstanding(now) == 0
    }
    pub(super) fn idle_transfer_ready(&self, work: Work, now: Instant) -> bool {
        self.available(now) && (self.pressure(now) == Pressure::Clear || work.paging())
    }
    pub(crate) fn idle_ready(&self, lease: &Lease, now: Instant) -> bool {
        self.current(lease) && lease.work().idle() && self.idle_transfer_ready(lease.work(), now)
    }
    pub(super) fn idle_admissible(&self, work: Work, now: Instant) -> bool {
        self.available(now)
            && (self.pressure(now) == Pressure::Clear
                || (work.paging()
                    && !self.occupants().any(|r| r.work.idle())
                    && self.bandwidth.last_info.is_none_or(|last| {
                        now.saturating_duration_since(last) >= Duration::from_secs(10)
                    })))
    }
    pub(super) fn note_idle(&mut self, now: Instant) {
        if self.pressure(now) == Pressure::Stable {
            self.bandwidth.last_info = Some(now);
        }
    }
}

#[test]
fn late_metadata_cannot_clear_playback_or_accelerate_the_budget() {
    use crate::storage::playback::Phase;
    let start = Instant::now();
    let mut d = Dispatcher::new(start);
    d.scope = Some((42, 7));
    let now = start + Duration::from_secs(61);
    d.report(
        Sample {
            session: "fixture".into(),
            seq: 1,
            phase: Phase::Connecting,
            buffered: 0.0,
            reserve: None,
        },
        now,
    )
    .unwrap();
    d.idle_metadata(42, 7, Receipt::history(None), now);
    d.idle_cover_payload(42, 7, 64 * 1024, now);
    let rates = d.idle_rates(42, 7, now);
    assert_eq!(rates.history_rpc_bps, 0);
    assert_eq!(rates.history_estimate_bps, 32 * 1024);
    assert_eq!(rates.cover_payload_bps, 16 * 1024);
    assert_eq!(d.bandwidth.outstanding(now + Duration::from_millis(750)), 0);
    assert!(!d.idle_admissible(Work::History, now + Duration::from_secs(1)));
    d.report(
        Sample {
            session: "fixture".into(),
            seq: 2,
            phase: Phase::Ended,
            buffered: 0.0,
            reserve: None,
        },
        now + Duration::from_secs(1),
    )
    .unwrap();
    assert!(d.idle_admissible(Work::History, now + Duration::from_secs(1)));
}
