//! Per-IPC-read counters. Capture the handle when submitting to the sender pool,
//! not when polling a shared socket (which also carries foreground transfers).
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, Default)]
pub(crate) struct Meter(Arc<Mutex<Counts>>);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub bytes: u64,
    pub replies: u64,
    pub attempts: u64,
}

tokio::task_local! { static READ: Meter; }

pub async fn measure<T>(read: impl Future<Output = T>) -> (T, Counts) {
    let meter = Meter::default();
    let result = READ.scope(meter.clone(), read).await;
    let counts = *meter.0.lock().unwrap();
    (result, counts)
}

impl Meter {
    pub(crate) fn capture() -> Option<Self> {
        READ.try_with(|meter| {
            let mut n = meter.0.lock().unwrap();
            n.attempts = n.attempts.saturating_add(1);
            meter.clone()
        })
        .ok()
    }

    pub(crate) fn received(&self, len: usize) {
        let mut n = self.0.lock().unwrap();
        n.bytes = n.bytes.saturating_add(len as u64);
        n.replies = n.replies.saturating_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn request_local_retries_and_shared_sender_are_isolated() {
        assert!(Meter::capture().is_none());
        let ((_, a), (_, b)) = tokio::join!(
            measure(async {
                let failed = Meter::capture().unwrap();
                tokio::task::yield_now().await;
                failed.received(48);
                Meter::capture().unwrap().received(1024);
            }),
            measure(async {
                let other = Meter::capture().unwrap();
                tokio::spawn(async move {
                    assert!(Meter::capture().is_none());
                    other.received(8192);
                })
                .await
                .unwrap();
            })
        );
        assert_eq!((a.attempts, a.replies, a.bytes), (2, 2, 1072));
        assert_eq!((b.attempts, b.replies, b.bytes), (1, 1, 8192));
        assert_eq!(measure(async {}).await.1, Counts::default());
        let (late, ended) = measure(async { Meter::capture().unwrap() }).await;
        late.received(4096);
        assert_eq!((ended.attempts, ended.replies, ended.bytes), (1, 0, 0));
        assert_eq!(measure(async {}).await.1, Counts::default());
    }
}
