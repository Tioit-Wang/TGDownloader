//! One receipt per network-capable read, never per IPC page, row, or consumer.
//! RPC bytes are inbound serialized rpc_result bodies, not TCP/IP totals.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Source {
    History,
    Dialogs,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Receipt {
    pub(crate) source: Source,
    bytes: u64,
    replies: u64,
}

const KIB: u64 = 1024;
// An older sidecar cannot report RPCs. Reserve a full 32-message scan even
// when filtering returns no items, and at least a full dialog RPC (private
// dialogs and metadata aren't in the output). These are policy allowances,
// not upper bounds or throughput samples. Never infer bytes from IPC size.
const HISTORY_ALLOWANCE: u64 = 32 * 4 * KIB;
const DIALOG_ALLOWANCE: u64 = 100 * 4 * KIB;

impl Receipt {
    pub(crate) fn history(data: Option<&Value>) -> Self {
        Self::read(Source::History, data, HISTORY_ALLOWANCE)
    }

    pub(crate) fn dialogs(data: Option<&Value>) -> Self {
        let groups = data.and_then(|v| v["total"].as_u64()).unwrap_or_default();
        let pages = groups.div_ceil(100).clamp(1, 1000);
        Self::read(Source::Dialogs, data, pages * DIALOG_ALLOWANCE)
    }

    fn read(source: Source, data: Option<&Value>, allowance: u64) -> Self {
        let mut estimate = allowance;
        if let Some(meter) = data.and_then(|v| v.get("rpc_meter_v1"))
            && let (Some(bytes), Some(replies), Some(attempts)) = (
                meter["bytes"].as_u64(),
                meter["replies"].as_u64(),
                meter["attempts"].as_u64(),
            )
            && (1..=8192).contains(&attempts)
            && replies <= attempts
            && (16 * replies..=16 * 1024 * KIB * replies).contains(&bytes)
            && bytes.is_multiple_of(4)
        {
            if replies == attempts {
                return Self {
                    source,
                    bytes,
                    replies,
                };
            }
            // A timeout followed by a retry may have partial bytes invisible
            // to the decoder. Don't add the known replies to a full estimate
            // twice or call the incomplete total a measurement.
            estimate = estimate.max(bytes + (attempts - replies) * allowance.min(DIALOG_ALLOWANCE));
        }
        Self {
            source,
            bytes: estimate,
            replies: 0,
        }
    }

    pub(crate) fn measured(self) -> u64 {
        if self.replies == 0 { 0 } else { self.bytes }
    }

    pub(crate) fn estimated(self) -> u64 {
        if self.replies == 0 { self.bytes } else { 0 }
    }

    pub(crate) fn budget(self) -> u64 {
        // Account conservatively for framing and requests in the limiter
        // only. This padding must never be reported as received bytes.
        self.bytes + self.replies * KIB
    }
}
