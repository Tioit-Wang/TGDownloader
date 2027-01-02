//! Opt-in, bounded, process-local diagnostics. Never log requests, errors, paths or identifiers.
use std::sync::{
    OnceLock,
    atomic::{AtomicU32, Ordering},
};
use std::time::Instant;

// Only fixed stage names and numeric deltas cross the diagnostics boundary.
pub(crate) fn part_timing(seq: u64, timing: &serde_json::Value) {
    let Some(times) = timing.as_array() else {
        return;
    };
    let layer = match times.len() {
        3 => "part-memory",
        4 => "part-disk",
        8 => "part-network",
        _ => return,
    };
    let mut previous = 0;
    for (i, time) in times.iter().enumerate() {
        let Some(ms) = time.as_u64() else { return };
        let stage = if i + 1 == times.len() {
            layer
        } else {
            [
                "source-lock",
                "validate",
                "fill-lock",
                "disk-miss",
                "backend-open",
                "pace",
                "network-read",
            ][i]
        };
        mark(stage, seq, ms.saturating_sub(previous));
        previous = ms;
    }
}

pub(crate) fn mark(stage: &'static str, value: u64, count: u64) {
    match stage {
        "opened" => crate::journal::Event::PreviewOpen.status(true),
        "released" => crate::journal::Event::PreviewClose.status(true),
        _ => (),
    }
    static START: OnceLock<Option<Instant>> = OnceLock::new();
    static SENT: AtomicU32 = AtomicU32::new(0);
    let Some(start) = START.get_or_init(|| {
        (std::env::var_os("TGD_MEDIA_TRACE").as_deref() == Some(std::ffi::OsStr::new("1")))
            .then(Instant::now)
    }) else {
        return;
    };
    if SENT.fetch_add(1, Ordering::Relaxed) < 16384
        && matches!(
            stage,
            "range-enter"
                | "range-join"
                | "range-admit"
                | "range-position"
                | "range-local"
                | "range-reply"
                | "range-retired"
                | "range-fetched"
                | "part-start"
                | "part-failed"
                | "part-elapsed"
                | "checkpoint-hit"
                | "checkpoint-miss"
                | "part-memory"
                | "part-disk"
                | "part-network"
                | "disk-miss"
                | "backend-open"
                | "pace"
                | "network-read"
        )
    {
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr().lock(),
            "media {} {stage} {value} {count}",
            start.elapsed().as_millis()
        );
    }
}
