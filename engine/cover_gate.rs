//! Account-local small-file cap. No control or file transport lease is held
//! while waiting here. A different source DC gets an independent queue.
use crate::{
    Result,
    connections::{ControlError, FilePool},
};
use grammers_client::{
    Client,
    tl::{enums as e, functions as f},
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak, atomic::{AtomicUsize, AtomicU64, Ordering::Relaxed}},
    time::Instant,
};
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore};

const DEFAULT: usize = 5;
const MAX: usize = 8;
const SMALL: &str = "small_queue_max_active_operations_count";

fn limit(config: &e::help::AppConfig) -> usize {
    if let e::help::AppConfig::Config(c) = config
        && let e::Jsonvalue::JsonObject(obj) = &c.config
    {
        for e::JsonobjectValue::JsonObjectValue(field) in &obj.value {
            if field.key == SMALL
                && let e::Jsonvalue::JsonNumber(n) = &field.value
                && n.value >= 1.
                && n.value.fract() == 0.
            {
                return (n.value as usize).min(MAX);
            }
        }
    }
    DEFAULT
}

#[derive(Default)]
pub(crate) struct Gate {
    limit: OnceCell<usize>,
    peak: AtomicUsize,
    queued: AtomicU64,
    queue_ms: AtomicU64,
    config_ms: AtomicU64,
    // Only active or waiting reads retain queues. Never replace a live one.
    queues: Mutex<HashMap<i32, Weak<Semaphore>>>,
}

impl Gate {
    // Aggregate counters only. Never include a route, identity or request payload.
    pub(crate) fn report(&self, out: &mut serde_json::Value) {
        out["cover_cap"] = self.limit.get().copied().unwrap_or(0).into();
        out["cover_peak_dc"] = self.peak.load(Relaxed).into();
        out["cover_queued"] = self.queued.load(Relaxed).into();
        out["cover_queue_ms"] = self.queue_ms.load(Relaxed).into();
        out["cover_config_ms"] = self.config_ms.load(Relaxed).into();
    }

    pub(crate) async fn acquire(
        &self,
        client: &Client,
        pool: &FilePool,
        dc: i32,
    ) -> Result<OwnedSemaphorePermit> {
        let start = Instant::now();
        let cap = self
            .limit
            .get_or_try_init(|| async {
                let request = f::help::GetAppConfig { hash: 0 };
                match pool.control_rpc(|| client.invoke(&request)).await {
                    Ok(config) => Ok(limit(&config)),
                    Err(ControlError::Stopped(reason)) => Err(reason),
                    Err(ControlError::Rpc(error)) => match crate::classify(error) {
                        // An unavailable optional setting is not a reason to
                        // bypass an account stop, authorization error or flood.
                        "rpc_bad_request" | "rpc_server" | "rpc_call_fail" | "rpc_timeout"
                        | "network" => Ok(DEFAULT),
                        reason => Err(reason),
                    },
                }
            })
            .await?;
        self.config_ms.fetch_max(start.elapsed().as_millis() as u64, Relaxed);
        self.permit(dc, *cap).await
    }

    async fn permit(&self, dc: i32, cap: usize) -> Result<OwnedSemaphorePermit> {
        if !(1..=i16::MAX as i32).contains(&dc) {
            return Err("invalid_dc");
        }
        let queue = {
            let mut queues = self.queues.lock().unwrap();
            queues.retain(|_, q| q.strong_count() > 0);
            let slot = queues.entry(dc).or_default();
            slot.upgrade().unwrap_or_else(|| {
                let queue = Arc::new(Semaphore::new(cap));
                *slot = Arc::downgrade(&queue);
                queue
            })
        };
        let queued = queue.available_permits() == 0;
        let start = Instant::now();
        let permit = queue.clone().acquire_owned().await.map_err(|_| "cancelled")?;
        self.peak.fetch_max(cap.saturating_sub(queue.available_permits()), Relaxed);
        if queued {
            self.queued.fetch_add(1, Relaxed);
            self.queue_ms.fetch_add(start.elapsed().as_millis() as u64, Relaxed);
        }
        Ok(permit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use grammers_client::tl::types as t;

    #[test]
    fn small_file_config_only_accepts_positive_integers_and_is_bounded() {
        let config = |key: &str, value| {
            e::help::AppConfig::Config(t::help::AppConfig {
                hash: 1,
                config: t::JsonObject {
                    value: vec![
                        t::JsonObjectValue {
                            key: key.into(),
                            value: t::JsonNumber { value }.into(),
                        }
                        .into(),
                    ],
                }
                .into(),
            })
        };
        for (value, expected) in [
            (0., 5),
            (-1., 5),
            (0.5, 5),
            (f64::INFINITY, 5),
            (1., 1),
            (4., 4),
            (32., 8),
        ] {
            assert_eq!(limit(&config(SMALL, value)), expected);
        }
        assert_eq!(
            limit(&config("large_queue_max_active_operations_count", 1.)),
            5
        );
        assert_eq!(limit(&e::help::AppConfig::NotModified), 5);
    }

    #[tokio::test]
    async fn same_dc_blocks_while_other_dc_runs_and_cancellation_releases_slots() {
        let gate = Gate::default();
        let mut permits = Vec::new();
        for _ in 0..DEFAULT {
            permits.push(gate.permit(2, DEFAULT).await.unwrap());
        }
        assert!(gate.permit(2, DEFAULT).now_or_never().is_none());
        let mut waiting = Box::pin(gate.permit(2, DEFAULT));
        assert!(waiting.as_mut().now_or_never().is_none());
        let other = gate.permit(3, DEFAULT).now_or_never().unwrap().unwrap();
        permits.pop();
        let resumed = waiting.now_or_never().unwrap().unwrap();
        assert!(gate.permit(2, DEFAULT).now_or_never().is_none());
        drop((other, resumed, permits));
        assert!(gate.permit(0, DEFAULT).await.is_err());
        let mut report = serde_json::json!({});
        gate.report(&mut report);
        assert_eq!(report["cover_peak_dc"], DEFAULT);
        assert_eq!(report["cover_queued"], 1);
        assert_eq!(report["cover_cap"], 0);
        let _one = gate.permit(5, 1).await.unwrap();
        assert_eq!(gate.queues.lock().unwrap().len(), 1);
        assert!(gate.permit(5, 1).now_or_never().is_none());
    }
}
