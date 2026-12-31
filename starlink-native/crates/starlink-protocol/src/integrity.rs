use crate::BlockBitSet;

/// Length-32 BLAKE3 output.
pub type Digest = [u8; 32];

/// Hashes one block (up to 4 MiB) with the widest SIMD kernel the CPU offers.
///
/// Blocks are already hashed in parallel with one another, so a single block is
/// hashed on one core: splitting it further only adds scheduling overhead.
pub fn hash_block(data: &[u8]) -> Digest {
    *blake3::hash(data).as_bytes()
}

/// `blake3(concat(block_hash_0..N))`, hashed on all cores for very large trees.
pub fn root_hash<'a>(digests: impl IntoIterator<Item = &'a Digest>) -> Digest {
    let mut joined = Vec::new();
    for digest in digests {
        joined.extend_from_slice(digest);
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update_rayon(&joined);
    *hasher.finalize().as_bytes()
}

/// Per-transfer block digests, filled in any order.
#[derive(Debug, Clone)]
pub struct DigestLedger {
    digests: Vec<Digest>,
    known: BlockBitSet,
}

impl DigestLedger {
    pub fn new(total_blocks: u32) -> Self {
        Self {
            digests: vec![[0; 32]; total_blocks as usize],
            known: BlockBitSet::new(total_blocks),
        }
    }

    pub fn record(&mut self, index: u32, digest: Digest) {
        if let Some(slot) = self.digests.get_mut(index as usize) {
            *slot = digest;
            self.known.insert(index);
        }
    }

    pub fn get(&self, index: u32) -> Option<Digest> {
        if self.known.contains(index) {
            self.digests.get(index as usize).copied()
        } else {
            None
        }
    }

    pub fn known(&self) -> &BlockBitSet {
        &self.known
    }

    /// The root, once every block digest is known.
    pub fn root(&self) -> Option<Digest> {
        self.known
            .is_complete()
            .then(|| root_hash(self.digests.iter()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_is_order_sensitive_and_needs_every_block() {
        let (a, b) = (hash_block(b"a"), hash_block(b"b"));
        let mut ledger = DigestLedger::new(2);
        ledger.record(1, b);
        assert_eq!(ledger.root(), None);
        ledger.record(0, a);
        assert_eq!(ledger.root(), Some(root_hash([&a, &b])));
        assert_ne!(ledger.root(), Some(root_hash([&b, &a])));
        let joined = [a, b].concat();
        assert_eq!(ledger.root(), Some(hash_block(&joined)));
    }

    #[test]
    fn root_of_ten_gib_is_fast() {
        let mut ledger = DigestLedger::new(2560);
        for index in 0..2560u32 {
            ledger.record(index, hash_block(&index.to_le_bytes()));
        }
        let started = std::time::Instant::now();
        assert!(ledger.root().is_some());
        let elapsed = started.elapsed();
        if !cfg!(debug_assertions) {
            assert!(elapsed.as_millis() < 5, "root took {elapsed:?}");
        }
    }
}
