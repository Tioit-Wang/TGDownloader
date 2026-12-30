use serde_json::{Value, json};
use std::time::Duration;

#[derive(Default)]
pub(super) struct Meter {
    baseline: Option<(Duration, u64)>,
    rate: u64,
}
impl Meter {
    pub(super) fn update(&mut self, p: &mut Value, now: Duration) {
        let Some(bytes) = p["bytes"].as_u64() else {
            *self = Self::default();
            return;
        };
        let (start, base) = *self.baseline.get_or_insert((now, bytes));
        if bytes < base {
            self.baseline = Some((now, bytes));
            self.rate = 0;
            return;
        }
        let elapsed = now.saturating_sub(start);
        // The engine reports roughly every 400 ms. Short clips may finish before a second.
        if elapsed >= Duration::from_millis(350) {
            self.rate = ((bytes - base) as f64 / elapsed.as_secs_f64()) as u64;
            self.baseline = Some((now, bytes));
        }
        if self.rate > 0
            && let Some(total) = p["total"].as_u64()
        {
            p["bps"] = json!(self.rate);
            p["eta"] = json!(total.saturating_sub(bytes).div_ceil(self.rate));
        }
    }
}
#[test]
fn resume_excludes_reused_bytes_and_retry_resets_rate() {
    let mut meter = Meter::default();
    let mut p = json!({"bytes":10000,"total":10501});
    meter.update(&mut p, Duration::ZERO);
    assert!(p.get("bps").is_none());
    let mut p = json!({"bytes":10200,"total":10501});
    meter.update(&mut p, Duration::from_secs(2));
    assert_eq!(p["bps"], 100);
    assert_eq!(p["eta"], 4);
    meter.update(&mut json!({"seconds":10}), Duration::from_secs(3));
    let mut p = json!({"bytes":10300,"total":10501});
    meter.update(&mut p, Duration::from_secs(14));
    assert!(p.get("eta").is_none());
}

#[test]
fn short_clip_reports_before_one_second() {
    let mut meter = Meter::default();
    meter.update(&mut json!({"bytes":128000}), Duration::ZERO);
    let mut p = json!({"bytes":328000,"total":1000000});
    meter.update(&mut p, Duration::from_millis(400));
    assert_eq!(p["bps"], 500000);
    assert_eq!(p["eta"], 2);
}
