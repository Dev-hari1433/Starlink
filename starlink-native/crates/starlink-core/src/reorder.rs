//! Puts blocks that arrive out of order back into file order, because phones
//! store a file much faster from start to end.

use std::collections::BTreeMap;

use starlink_protocol::BlockBitSet;

/// Blocks waiting to be written.
#[derive(Debug)]
pub(crate) struct Reorder<T> {
    waiting: BTreeMap<u32, T>,
    /// On disk, or handed out to be written.
    done: BlockBitSet,
    next: u32,
    /// Waiting for a gap to close ends at this many blocks.
    limit: usize,
}

impl<T> Reorder<T> {
    pub fn new(done: BlockBitSet, limit: usize) -> Self {
        let mut order = Self {
            waiting: BTreeMap::new(),
            done,
            next: 0,
            limit: limit.max(1),
        };
        order.skip_done();
        order
    }

    fn skip_done(&mut self) {
        while self.next < self.done.len() && self.done.contains(self.next) {
            self.next += 1;
        }
    }

    pub fn push(&mut self, index: u32, block: T) {
        self.waiting.insert(index, block);
    }

    pub fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }

    /// What should be written now, in order. With `all`, or when too much has
    /// piled up behind a gap, that includes blocks after the gap.
    pub fn take(&mut self, all: bool) -> Vec<(u32, T)> {
        let mut ready = Vec::new();
        while let Some(entry) = self.waiting.first_entry() {
            let index = *entry.key();
            if index > self.next && !all && self.waiting.len() < self.limit {
                break;
            }
            if let Some(block) = self.waiting.remove(&index) {
                self.done.insert(index);
                self.skip_done();
                ready.push((index, block));
            }
        }
        ready
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn indices(batch: Vec<(u32, ())>) -> Vec<u32> {
        batch.into_iter().map(|(index, ())| index).collect()
    }

    #[test]
    fn gaps_are_waited_for_but_not_forever() {
        let mut done = BlockBitSet::new(20);
        done.insert(0);
        done.insert(3);
        let mut order = Reorder::new(done, 4);
        order.push(2, ());
        assert_eq!(indices(order.take(false)), [0u32; 0]);
        order.push(1, ());
        // Block 3 came with an earlier session.
        assert_eq!(indices(order.take(false)), [1, 2]);
        order.push(4, ());
        assert_eq!(indices(order.take(false)), [4]);
        for index in [9, 7, 8] {
            order.push(index, ());
        }
        assert_eq!(indices(order.take(false)), [0u32; 0]);
        order.push(10, ());
        // Four are waiting: the lowest goes first, the rest stays below the limit.
        assert_eq!(indices(order.take(false)), [7]);
        order.push(5, ());
        assert_eq!(indices(order.take(false)), [5]);
        order.push(6, ());
        assert_eq!(indices(order.take(false)), [6, 8, 9, 10]);
        order.push(19, ());
        assert_eq!(indices(order.take(true)), [19]);
        assert!(order.is_empty());
    }
}
