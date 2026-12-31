use serde::{Deserialize, Serialize};

use crate::ProtocolError;

/// One bit per block of a transfer; a set bit means "verified and written".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockBitSet {
    len: u32,
    words: Vec<u64>,
}

impl BlockBitSet {
    pub fn new(len: u32) -> Self {
        Self {
            len,
            words: vec![0; (len as usize).div_ceil(64)],
        }
    }

    pub fn len(&self) -> u32 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Sets a bit. Returns `true` when the bit was previously clear.
    pub fn insert(&mut self, index: u32) -> bool {
        if index >= self.len {
            return false;
        }
        let mask = 1u64 << (index % 64);
        match self.words.get_mut(index as usize / 64) {
            Some(word) => {
                let fresh = *word & mask == 0;
                *word |= mask;
                fresh
            }
            None => false,
        }
    }

    pub fn remove(&mut self, index: u32) {
        if index < self.len
            && let Some(word) = self.words.get_mut(index as usize / 64)
        {
            *word &= !(1u64 << (index % 64));
        }
    }

    pub fn contains(&self, index: u32) -> bool {
        index < self.len
            && self
                .words
                .get(index as usize / 64)
                .is_some_and(|word| word & (1u64 << (index % 64)) != 0)
    }

    pub fn count(&self) -> u32 {
        self.words.iter().map(|word| word.count_ones()).sum()
    }

    pub fn is_complete(&self) -> bool {
        self.count() == self.len
    }

    pub fn iter_missing(&self) -> impl Iterator<Item = u32> + '_ {
        (0..self.len).filter(|index| !self.contains(*index))
    }

    pub fn iter_set(&self) -> impl Iterator<Item = u32> + '_ {
        (0..self.len).filter(|index| self.contains(*index))
    }

    /// Checks a bitmap received from a peer or loaded from disk: the word count
    /// must match, and no bit past the end may be set.
    pub fn validate(&self, expected_len: u32) -> Result<(), ProtocolError> {
        let tail_bits = self.len % 64;
        let tail_ok = tail_bits == 0
            || self
                .words
                .last()
                .is_some_and(|word| word & !((1u64 << tail_bits) - 1) == 0);
        if self.len == expected_len
            && self.words.len() == (self.len as usize).div_ceil(64)
            && tail_ok
        {
            Ok(())
        } else {
            Err(ProtocolError::BitSetMismatch)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_count_and_missing() {
        let mut bits = BlockBitSet::new(130);
        assert!(bits.insert(0));
        assert!(!bits.insert(0));
        assert!(bits.insert(129));
        assert!(!bits.insert(130), "out of range is ignored");
        assert_eq!(bits.count(), 2);
        assert_eq!(bits.iter_missing().count(), 128);
        bits.remove(0);
        assert!(!bits.contains(0));
        for index in 0..130 {
            bits.insert(index);
        }
        assert!(bits.is_complete());
    }

    #[test]
    fn hostile_bitmaps_are_rejected() {
        let short = BlockBitSet {
            len: 130,
            words: vec![0; 1],
        };
        assert!(short.validate(130).is_err());
        let stray = BlockBitSet {
            len: 3,
            words: vec![0b1000],
        };
        assert!(stray.validate(3).is_err());
        assert!(BlockBitSet::new(3).validate(4).is_err());
        assert!(BlockBitSet::new(0).validate(0).is_ok());
    }
}
