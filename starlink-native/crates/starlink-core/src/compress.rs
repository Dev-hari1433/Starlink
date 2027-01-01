//! Optional LZ4 compression of blocks, used only where it clearly pays off.

use std::sync::Mutex;

use starlink_storage::{Slab, StorageError};

use crate::transfer::lock;

/// Bytes of the length that precedes a compressed block.
pub(crate) const PREFIX: usize = 4;
/// Compressed at first, to find out cheaply whether the rest is worth it.
const SAMPLE: usize = 64 * 1024;
/// A block must shrink by at least 15 percent.
const WORTH_PERCENT: usize = 85;

/// Endings of formats that are compressed already.
const PACKED: &[&str] = &[
    "3gp", "7z", "aab", "aac", "apk", "avi", "avif", "br", "bz2", "cab", "crx", "dmg", "docx",
    "epub", "flac", "gif", "gz", "heic", "heif", "ipa", "iso", "jar", "jpeg", "jpg", "jxl", "lz4",
    "m4a", "m4v", "mkv", "mov", "mp3", "mp4", "mpeg", "mpg", "msi", "msix", "odt", "ogg", "opus",
    "pdf", "png", "pptx", "rar", "tgz", "ts", "webm", "webp", "wma", "wmv", "xapk", "xlsx", "xz",
    "zip", "zst",
];

/// Whether a file with this name cannot shrink any further.
pub(crate) fn is_packed(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').is_some_and(|(_, ending)| {
        PACKED
            .binary_search(&ending.to_ascii_lowercase().as_str())
            .is_ok()
    })
}

/// Recycled work buffers. There are never more than I/O threads.
#[derive(Debug, Default)]
pub(crate) struct Compressor {
    scratch: Mutex<Vec<Vec<u8>>>,
}

impl Compressor {
    fn with_scratch<T>(&self, len: usize, work: impl FnOnce(&mut [u8]) -> T) -> T {
        let mut buffer = lock(&self.scratch).pop().unwrap_or_default();
        if buffer.len() < len {
            buffer.resize(len, 0);
        }
        let result = work(&mut buffer[..len]);
        lock(&self.scratch).push(buffer);
        result
    }

    /// Replaces the slab's content with `[length][LZ4 block]` and returns true,
    /// or leaves it alone when that would save too little. Blocking.
    pub fn shrink(&self, slab: &mut Slab) -> bool {
        let len = slab.len();
        let room = lz4_flex::block::get_maximum_output_size(len);
        self.with_scratch(room, |scratch| {
            let worth = |from: usize, to: usize| to * 100 <= from * WORTH_PERCENT;
            let sample = slab.as_ref();
            let middle = (len / 2).saturating_sub(SAMPLE / 2);
            let sample = &sample[middle..(middle + SAMPLE).min(len)];
            let small = lz4_flex::block::compress_into(sample, scratch);
            if !small.is_ok_and(|small| worth(sample.len(), small)) {
                return false;
            }
            match lz4_flex::block::compress_into(slab.as_ref(), scratch) {
                Ok(small) if worth(len, small + PREFIX) => {
                    let out = slab.as_mut();
                    out[..PREFIX].copy_from_slice(&(small as u32).to_le_bytes());
                    out[PREFIX..PREFIX + small].copy_from_slice(&scratch[..small]);
                    slab.resize(PREFIX + small);
                    true
                }
                _ => false,
            }
        })
    }

    /// Undoes [`Self::shrink`], after the length was taken off. Blocking.
    pub fn expand(&self, index: u32, slab: &mut Slab, len: usize) -> Result<(), StorageError> {
        self.with_scratch(len, |scratch| {
            match lz4_flex::block::decompress_into(slab.as_ref(), scratch) {
                Ok(full) if full == len => {
                    slab.resize(len);
                    slab.as_mut().copy_from_slice(scratch);
                    Ok(())
                }
                _ => Err(StorageError::CorruptBlock(index)),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use starlink_storage::{MemoryProfile, SlabPool};

    #[test]
    fn packed_files_are_recognized_by_name() {
        assert!(PACKED.is_sorted());
        for name in ["a.mp4", "x/y/IMG.HEIC", "a.b.zip"] {
            assert!(is_packed(name), "{name}");
        }
        for name in ["a.log", "mp4", "x.zip/readme", "main.rs", ""] {
            assert!(!is_packed(name), "{name}");
        }
    }

    #[tokio::test]
    async fn text_shrinks_and_noise_is_left_alone() -> Result<(), StorageError> {
        let (pool, lz4) = (SlabPool::new(MemoryProfile::Mobile), Compressor::default());
        let text: Vec<u8> = (0..200_000u32)
            .flat_map(|line| format!("{line} ok\n").into_bytes())
            .take(1_000_000)
            .collect();
        let mut slab = pool.acquire(text.len()).await?;
        slab.as_mut().copy_from_slice(&text);
        assert!(lz4.shrink(&mut slab));
        assert!(slab.len() < text.len() * 85 / 100);
        // What the receiver has after reading the length.
        let small = slab.len() - PREFIX;
        slab.as_mut().copy_within(PREFIX.., 0);
        slab.resize(small);
        lz4.expand(0, &mut slab, text.len())?;
        assert!(slab.as_ref() == text);
        // Damage is an error, never a panic.
        for at in (0..1000).step_by(7) {
            slab.as_mut()[at] = 0xFF;
        }
        slab.resize(1000);
        assert!(lz4.expand(0, &mut slab, text.len()).is_err());

        let mut noise = pool.acquire(1_000_000).await?;
        for (index, part) in noise.as_mut().chunks_mut(32).enumerate() {
            let digest = starlink_protocol::hash_block(&index.to_le_bytes());
            part.copy_from_slice(&digest[..part.len()]);
        }
        let before = noise.as_ref().to_vec();
        assert!(!lz4.shrink(&mut noise));
        assert!(noise.as_ref() == before);
        Ok(())
    }
}
