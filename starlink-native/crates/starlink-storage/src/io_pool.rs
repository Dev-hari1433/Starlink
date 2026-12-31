use std::sync::Arc;

use tokio::sync::Semaphore;

use crate::StorageError;

/// Bounded gateway to `spawn_blocking`, so disk latency and hashing never occupy
/// the async workers that move network traffic.
#[derive(Debug, Clone)]
pub struct IoPool {
    permits: Arc<Semaphore>,
}

impl IoPool {
    pub fn new(workers: usize) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(workers.max(1))),
        }
    }

    /// Runs `job` on a blocking thread once a worker slot is free.
    pub async fn run<T, E, F>(&self, job: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + Send + 'static,
        F: FnOnce() -> Result<T, E> + Send + 'static,
    {
        let permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| StorageError::WorkerFailed)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            job()
        })
        .await
        .map_err(|_| StorageError::WorkerFailed)?
    }
}
