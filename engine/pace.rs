//! Separate FIFO byte budgets for file downloads and interactive previews.
use std::time::Duration;
use tokio::{
    sync::{Mutex, watch},
    time::{Instant, sleep_until},
};

pub(super) struct Pace {
    pub(super) bytes_per_second: usize,
    finish: Mutex<Instant>,
    preview_finish: Mutex<Instant>,
    playback: watch::Sender<usize>,
}

impl Pace {
    pub(super) fn new(bytes_per_second: usize) -> Self {
        Self {
            bytes_per_second,
            finish: Mutex::new(Instant::now()),
            preview_finish: Mutex::new(Instant::now()),
            playback: watch::channel(0).0,
        }
    }

    pub(super) fn set_playback_cap(&self, cap: usize) {
        self.playback.send_if_modified(|current| {
            let changed = *current != cap;
            *current = cap;
            changed
        });
    }

    pub(super) async fn admit(&self, len: usize) {
        if self.bytes_per_second == 0 && *self.playback.borrow() == 0 {
            return;
        }
        // Keep the FIFO position while recomputing only the unserved part
        // of this block. No task cancellation, socket changes or lost credits.
        let _slot = self.finish.lock().await;
        let mut cap = self.playback.subscribe();
        let mut remaining = len as u128 * 1_000_000_000;
        while remaining > 0 {
            let rate = match (self.bytes_per_second, *cap.borrow_and_update()) {
                (0, 0) => break,
                (0, r) | (r, 0) => r,
                (a, b) => a.min(b),
            } as u128;
            let start = Instant::now();
            let due = start + Duration::from_nanos(remaining.div_ceil(rate) as u64);
            tokio::select! {
                _ = sleep_until(due) => break,
                _ = cap.changed() => {
                    remaining = remaining.saturating_sub(start.elapsed().as_nanos() * rate);
                }
            }
        }
    }

    // Video and covers share this cap even when downloads are unlimited.
    pub(super) async fn admit_preview(&self, len: usize) {
        Self::wait(&self.preview_finish, len, 10_000_000).await;
    }

    async fn wait(queue: &Mutex<Instant>, len: usize, rate: usize) {
        // Don't bank idle time. Commit only after the wait so cancellation
        // releases the lock and doesn't leave a queue of phantom reservations.
        let mut finish = queue.lock().await;
        let nanos = (len as u128 * 1_000_000_000).div_ceil(rate as u128);
        let start = (*finish).max(Instant::now());
        let due = start + Duration::from_nanos(nanos as u64);
        sleep_until(due).await;
        *finish = due;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn pace_unlimited_skips_queue_and_timer() {
        let gate = Pace::new(0);
        let _held = gate.finish.lock().await;
        let now = Instant::now();
        tokio::time::timeout(Duration::from_secs(1), gate.admit(100_000_000))
            .await
            .unwrap();
        assert_eq!(now.elapsed(), Duration::ZERO);
    }

    #[tokio::test(start_paused = true)]
    async fn pace_previews_share_a_bound_independent_of_downloads() {
        for rate in [100_000, 0] {
            let gate = Pace::new(rate);
            let _blocked_downloads = gate.finish.lock().await;
            let now = Instant::now();
            let previews = async {
                tokio::join!(gate.admit_preview(100_000), gate.admit_preview(100_000));
            };
            tokio::time::timeout(Duration::from_millis(50), previews)
                .await
                .unwrap();
            assert_eq!(now.elapsed(), Duration::from_millis(20));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pace_two_files_share_one_byte_budget() {
        let gate = Pace::new(10_000_000);
        let now = Instant::now();
        let file = async || {
            for _ in 0..50 {
                gate.admit(100_000).await;
            }
        };
        tokio::join!(file(), file());
        assert_eq!(now.elapsed(), Duration::from_secs(1));
        tokio::time::advance(Duration::from_secs(10)).await;
        let now = Instant::now();
        gate.admit(1_234_567).await;
        assert!((123_456_700..=125_000_000).contains(&now.elapsed().as_nanos()));
    }

    #[tokio::test(start_paused = true)]
    async fn pace_cancel_releases_budget() {
        let gate = Pace::new(100_000);
        assert!(
            tokio::time::timeout(Duration::from_millis(5), gate.admit(100_000))
                .await
                .is_err()
        );
        let now = Instant::now();
        gate.admit(1000).await;
        assert_eq!(now.elapsed(), Duration::from_millis(10));
    }

    #[tokio::test(start_paused = true)]
    async fn pace_playback_reprices_inflight_without_restarting() {
        let gate = Pace::new(1_048_576);
        let now = Instant::now();
        let change = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            gate.set_playback_cap(131_072);
            tokio::time::sleep(Duration::from_secs(2)).await;
            gate.set_playback_cap(0);
        };
        tokio::join!(gate.admit(1_048_576), change);
        assert_eq!(now.elapsed(), Duration::from_millis(2750));
        let gate = Pace::new(0);
        gate.set_playback_cap(131_072);
        let now = Instant::now();
        tokio::join!(gate.admit(65_536), gate.admit(65_536));
        assert_eq!(now.elapsed(), Duration::from_secs(1));
        gate.set_playback_cap(0);
        gate.admit(1_048_576).await;
        assert_eq!(now.elapsed(), Duration::from_secs(1));
        println!(
            "FIXTURE T3c A1 one admission 1MiB 0/500/2500ms normal/protect/normal elapsed=2750ms; unlimited two workers protected aggregate=131072B/s"
        );
    }

    #[test]
    fn pace_cli_bounds_and_independent_connections() {
        let parse = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(std::ffi::OsString::from).collect();
            crate::cli::request(&args, Default::default()).map(|(req, _)| req)
        };
        let flag = "--bytes-per-second";
        assert_eq!(parse(&["--user"]).unwrap().bytes_per_second, 10_000_000);
        for rate in [0, 100_000, 10_000_000, 100_000_000] {
            let req = parse(&[
                "--user",
                "--connections",
                "3",
                flag,
                &rate.to_string(),
                "--max-rps",
                "5",
            ])
            .unwrap();
            assert_eq!(
                (req.connections, req.bytes_per_second, req.desktop_rate),
                (3, rate, Some(5))
            );
        }
        for bad in ["", "00", "+0", "-0", "-1", "1", "99999", "100000001", "abc"] {
            assert!(parse(&["--user", flag, bad]).is_err(), "{bad:?}");
        }
        assert!(parse(&["--user", flag]).is_err());
        assert!(parse(&["--user", flag, "0", flag, "0"]).is_err());
        assert!(parse(&["--user", flag, "0", "--max-rps", "0"]).is_err());
        assert!(parse(&["--login", flag, "0"]).is_err());
    }
}
