use std::sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicUsize, Ordering},
};

use bytes::BytesMut;
use starlink_protocol::{BLOCK_SIZE, MIN_BLOCK_SIZE};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::StorageError;

/// Smallest slab, and the unit in which the budget is counted.
const UNIT: usize = MIN_BLOCK_SIZE;
/// Slab sizes, one for each block size in use.
const SIZES: [usize; 3] = [MIN_BLOCK_SIZE, PHONE_BLOCK_SIZE, BLOCK_SIZE];
/// Large enough that a fast Wi-Fi lane is rarely between two blocks, and small
/// enough that the last ones do not keep it busy for long.
const PHONE_BLOCK_SIZE: usize = 2 * UNIT;

/// How much payload memory a device may have in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MemoryProfile {
    /// 64 MiB: 16 slabs of 4 MiB, or 32 of 2 MiB when a phone takes part.
    #[default]
    Desktop,
    /// 32 MiB: 16 slabs of 2 MiB, enough to keep receiving through a write
    /// spike of slow flash storage.
    Mobile,
}

impl MemoryProfile {
    /// Payload memory in bytes.
    pub fn budget(self) -> usize {
        match self {
            Self::Desktop => 64 * UNIT,
            Self::Mobile => 32 * UNIT,
        }
    }

    /// Largest block this device offers to work with.
    pub fn block_size(self) -> u32 {
        match self {
            Self::Desktop => BLOCK_SIZE as u32,
            Self::Mobile => PHONE_BLOCK_SIZE as u32,
        }
    }
}

#[derive(Debug, Default)]
struct Buffers {
    /// Recycled buffers of each size in [`SIZES`].
    free: [Vec<BytesMut>; SIZES.len()],
    /// Everything allocated, in use or free, in units.
    allocated: usize,
}

impl Buffers {
    /// A buffer of size class `class`. The caller holds permits for it, so
    /// releasing free buffers of the other size always makes enough room.
    fn take(&mut self, class: usize, budget: usize) -> BytesMut {
        if let Some(buffer) = self.free[class].pop() {
            return buffer;
        }
        let units = SIZES[class] / UNIT;
        for other in 0..SIZES.len() {
            while self.allocated + units > budget && self.free[other].pop().is_some() {
                self.allocated -= SIZES[other] / UNIT;
            }
        }
        self.allocated += units;
        BytesMut::zeroed(SIZES[class])
    }
}

#[derive(Debug)]
struct Shared {
    buffers: Mutex<Buffers>,
    in_use: AtomicUsize,
    peak: AtomicUsize,
    capacity: usize,
}

/// Recycled buffers with a fixed budget. Never holds more memory than that.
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
        let capacity = profile.budget() / UNIT;
        Self {
            shared: Arc::new(Shared {
                buffers: Mutex::default(),
                in_use: AtomicUsize::new(0),
                peak: AtomicUsize::new(0),
                capacity,
            }),
            permits: Arc::new(Semaphore::new(capacity)),
        }
    }

    /// Waits for a free slab and sizes it to `len` bytes (at most 4 MiB).
    pub async fn acquire(&self, len: usize) -> Result<Slab, StorageError> {
        let class = SIZES
            .iter()
            .position(|size| len <= *size)
            .unwrap_or(SIZES.len() - 1);
        let units = SIZES[class] / UNIT;
        let permit = self
            .permits
            .clone()
            .acquire_many_owned(units as u32)
            .await
            .map_err(|_| StorageError::PoolClosed)?;
        let buffer = self
            .shared
            .buffers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take(class, self.shared.capacity);
        let in_use = self.shared.in_use.fetch_add(units, Ordering::AcqRel) + units;
        self.shared.peak.fetch_max(in_use, Ordering::AcqRel);
        Ok(Slab {
            buffer,
            len: len.min(SIZES[class]),
            class,
            shared: self.shared.clone(),
            _permit: permit,
        })
    }

    pub fn stats(&self) -> SlabPoolStats {
        let bytes = |units: usize| (units * UNIT) as u64;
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
    class: usize,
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

    /// Changes how much of the buffer is in use, up to its capacity.
    pub fn resize(&mut self, len: usize) {
        self.len = len.min(self.buffer.len());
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
        let units = SIZES[self.class] / UNIT;
        self.shared.in_use.fetch_sub(units, Ordering::AcqRel);
        self.shared
            .buffers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .free[self.class]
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
        for _ in 0..32 {
            held.push(pool.acquire(10).await?);
        }
        let blocked = tokio::time::timeout(Duration::from_millis(20), pool.acquire(1)).await;
        assert!(blocked.is_err());
        assert_eq!(pool.stats().peak_bytes, 32 * 1024 * 1024);
        held.pop();
        assert_eq!(pool.acquire(MIN_BLOCK_SIZE).await?.len(), MIN_BLOCK_SIZE);
        drop(held);
        assert_eq!(pool.stats().in_use_bytes, 0);
        Ok(())
    }

    #[tokio::test]
    async fn slab_sizes_share_one_budget() -> Result<(), StorageError> {
        let pool = SlabPool::new(MemoryProfile::Desktop);
        for len in [BLOCK_SIZE, MIN_BLOCK_SIZE, PHONE_BLOCK_SIZE, BLOCK_SIZE] {
            let count = pool.stats().capacity_bytes as usize / len;
            let mut held = Vec::new();
            for _ in 0..count {
                held.push(pool.acquire(len).await?);
            }
            assert!(held.iter().all(|slab| slab.len() == len));
            drop(held);
            let buffers = pool
                .shared
                .buffers
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            assert!(buffers.allocated <= 64);
            let free: usize = (0..SIZES.len())
                .map(|class| buffers.free[class].len() * SIZES[class] / UNIT)
                .sum();
            assert_eq!(free, buffers.allocated);
        }
        assert_eq!(pool.stats().peak_bytes, 64 * 1024 * 1024);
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
        assert_eq!(pool.stats().in_use_bytes, MIN_BLOCK_SIZE as u64);
        assert_eq!(&tail[..], b"cd");
        drop(tail);
        assert_eq!(pool.stats().in_use_bytes, 0);
        Ok(())
    }
}
