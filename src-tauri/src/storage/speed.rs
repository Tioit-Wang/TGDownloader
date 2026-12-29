use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

// Samples are ephemeral, scoped to one queue run, never persisted.
pub(crate) const MAX_FILES: usize = 4;
#[derive(Default)]
pub(crate) struct Speed(Mutex<[Option<Sample>; MAX_FILES]>);
struct Sample {
    user: i64,
    root: String,
    at: Instant,
    rate: u64,
}
impl Speed {
    pub(crate) fn report(&self, user: i64, root: &str, slot: usize, rate: u64) {
        if let Ok(mut samples) = self.0.lock() {
            samples[slot] = (rate > 0).then(|| Sample {
                user,
                root: root.into(),
                at: Instant::now(),
                rate,
            });
        }
    }
    pub(crate) fn current(&self, user: i64, root: &str) -> u64 {
        self.0
            .lock()
            .map(|samples| {
                samples
                    .iter()
                    .flatten()
                    .filter(|s| {
                        s.user == user && s.root == root && s.at.elapsed() < Duration::from_secs(4)
                    })
                    .map(|s| s.rate)
                    .fold(0, u64::saturating_add)
            })
            .unwrap_or(0)
    }
}

#[test]
fn speed_is_scoped_and_expires() {
    let speed = Speed::default();
    speed.report(1, "root", 0, 1024);
    speed.report(1, "root", 1, 2048);
    assert_eq!(speed.current(1, "root"), 3072);
    speed.report(1, "root", 2, 4096);
    speed.report(1, "root", 3, 8192);
    assert_eq!(speed.current(1, "root"), 15_360);
    speed.report(1, "root", 2, 0);
    speed.report(1, "root", 3, 0);
    assert_eq!(speed.current(2, "root"), 0);
    assert_eq!(speed.current(1, "other"), 0);
    speed.report(1, "root", 1, 0);
    assert_eq!(speed.current(1, "root"), 1024);
    speed.0.lock().unwrap()[0].as_mut().unwrap().at -= Duration::from_secs(5);
    assert_eq!(speed.current(1, "root"), 0);
}
