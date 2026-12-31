use std::sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicUsize, Ordering},
};

use bytes::BytesMut;
use starlink_protocol::BLOCK_SIZE;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::StorageError;

/// How much payload memory a device may have in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MemoryProfile {
    /// 16 slabs, 64 MiB.
    #[default]
    Desktop,
    /// 6 slabs, 24 MiB.
    Mobile,
}

impl MemoryProfile {
    pub fn slabs(self) -> usize {
        match self {
            Self::Desktop => 16,
            Self::Mobile => 6,
        }
    }
}

#[derive(Debug)]
struct Shared {
    free: Mutex<Vec<BytesMut>>,
    in_use: AtomicUsize,
    peak: AtomicUsize,
    capacity: usize,
}

/// Fixed set of recycled 4 MiB buffers. Allocated once, never grown.
#[derive(Debug, Clone)]
pub struct SlabPool {
    shared: Arc<Shared>,
    permits: Arc<Semaphore>,
}

/// Point-in-time pool usage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SlabPoolStats {
    pub in_use_bytes: u64,
    pub peak_bytes: u64,
    pub capacity_bytes: u64,
}

impl SlabPool {
    pub fn new(profile: MemoryProfile) -> Self {
        let capacity = profile.slabs();
        Self {
            shared: Arc::new(Shared {
                free: Mutex::new(
                    (0..capacity)
                        .map(|_| BytesMut::zeroed(BLOCK_SIZE))
                        .collect(),
                ),
                in_use: AtomicUsize::new(0),
                peak: AtomicUsize::new(0),
                capacity,
            }),
            permits: Arc::new(Semaphore::new(capacity)),
        }
    }

    /// Waits for a free slab and sizes it to `len` bytes (at most 4 MiB).
    pub async fn acquire(&self, len: usize) -> Result<Slab, StorageError> {
        let permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| StorageError::PoolClosed)?;
        let buffer = self
            .shared
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop()
            .ok_or(StorageError::PoolClosed)?;
        let in_use = self.shared.in_use.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.peak.fetch_max(in_use, Ordering::AcqRel);
        Ok(Slab {
            buffer,
            len: len.min(BLOCK_SIZE),
            shared: self.shared.clone(),
            _permit: permit,
        })
    }

    pub fn stats(&self) -> SlabPoolStats {
        let bytes = |slabs: usize| (slabs * BLOCK_SIZE) as u64;
        SlabPoolStats {
            in_use_bytes: bytes(self.shared.in_use.load(Ordering::Acquire)),
            peak_bytes: bytes(self.shared.peak.load(Ordering::Acquire)),
            capacity_bytes: bytes(self.shared.capacity),
        }
    }
}

/// Exclusive use of one pooled buffer; returns to the pool when dropped.
#[derive(Debug)]
pub struct Slab {
    buffer: BytesMut,
    len: usize,
    shared: Arc<Shared>,
    // Released after `Drop::drop` has put the buffer back.
    _permit: OwnedSemaphorePermit,
}

impl Slab {
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

impl AsRef<[u8]> for Slab {
    fn as_ref(&self) -> &[u8] {
        &self.buffer[..self.len]
    }
}

impl AsMut<[u8]> for Slab {
    fn as_mut(&mut self) -> &mut [u8] {
        &mut self.buffer[..self.len]
    }
}

impl Drop for Slab {
    fn drop(&mut self) {
        let buffer = std::mem::take(&mut self.buffer);
        self.shared.in_use.fetch_sub(1, Ordering::AcqRel);
        self.shared
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(buffer);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn pool_never_exceeds_its_budget() -> Result<(), StorageError> {
        let pool = SlabPool::new(MemoryProfile::Mobile);
        let mut held = Vec::new();
        for _ in 0..6 {
            held.push(pool.acquire(10).await?);
        }
        let blocked = tokio::time::timeout(Duration::from_millis(20), pool.acquire(1)).await;
        assert!(blocked.is_err());
        assert_eq!(pool.stats().peak_bytes, 24 * 1024 * 1024);
        held.pop();
        assert_eq!(pool.acquire(usize::MAX).await?.len(), BLOCK_SIZE);
        drop(held);
        assert_eq!(pool.stats().in_use_bytes, 0);
        Ok(())
    }

    #[tokio::test]
    async fn slab_survives_as_shared_bytes() -> Result<(), StorageError> {
        let pool = SlabPool::new(MemoryProfile::Mobile);
        let mut slab = pool.acquire(4).await?;
        slab.as_mut().copy_from_slice(b"abcd");
        let bytes = bytes::Bytes::from_owner(slab);
        let tail = bytes.slice(2..);
        drop(bytes);
        assert_eq!(pool.stats().in_use_bytes, BLOCK_SIZE as u64);
        assert_eq!(&tail[..], b"cd");
        drop(tail);
        assert_eq!(pool.stats().in_use_bytes, 0);
        Ok(())
    }
}
