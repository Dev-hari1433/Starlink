use std::sync::Arc;

use crate::{DIGEST_LEN, Digest, Manifest, ProtocolError, hash_block, is_block_size};

/// Bytes of the entry-count prefix in a bundle slab.
const BUNDLE_PREFIX: usize = 4;
/// `[file_id u32][len u32][blake3 32]` per bundled file.
const BUNDLE_ENTRY: usize = 8 + DIGEST_LEN;
/// Bounds the number of file creations one block can trigger.
const MAX_BUNDLE_FILES: usize = 4096;

/// What a block contains.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockLayout {
    File {
        file_id: u32,
        offset: u64,
    },
    Bundle {
        /// Files in the slab, in order.
        file_ids: Arc<[u32]>,
    },
}

/// One schedulable unit: at most one block size on the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockDesc {
    pub index: u32,
    pub payload_len: u32,
    pub layout: BlockLayout,
}

#[derive(Debug, Clone)]
enum Region {
    File { file_id: u32, size: u64 },
    Bundle { file_ids: Arc<[u32]>, payload: u32 },
}

/// Deterministic block layout that both peers derive from the same manifest and
/// the block size they agreed on. Files smaller than half a block are packed
/// together into bundles.
///
/// Memory use is proportional to the number of files, not the number of blocks,
/// so a multi-terabyte file costs the same as a small one.
#[derive(Debug, Clone)]
pub struct TransferPlan {
    regions: Vec<(u32, Region)>,
    block_size: u32,
    total_blocks: u32,
    total_bytes: u64,
}

impl TransferPlan {
    pub fn new(manifest: &Manifest, block_size: u32) -> Result<Self, ProtocolError> {
        if !is_block_size(block_size) {
            return Err(ProtocolError::BadBlockSize(block_size));
        }
        manifest.validate()?;
        let (block, threshold) = (u64::from(block_size), u64::from(block_size / 2));
        let mut builder = PlanBuilder::default();
        let mut pending: Vec<u32> = Vec::new();
        let mut pending_len = BUNDLE_PREFIX;
        for (position, file) in manifest.files.iter().enumerate() {
            let file_id = u32::try_from(position).map_err(|_| ProtocolError::TransferTooLarge)?;
            if file.size >= threshold {
                let blocks = u32::try_from(file.size.div_ceil(block))
                    .map_err(|_| ProtocolError::TransferTooLarge)?;
                builder.push(
                    Region::File {
                        file_id,
                        size: file.size,
                    },
                    blocks,
                )?;
                continue;
            }
            let needed = BUNDLE_ENTRY + file.size as usize;
            if pending_len + needed > block_size as usize || pending.len() == MAX_BUNDLE_FILES {
                builder.push_bundle(&mut pending, &mut pending_len)?;
            }
            pending.push(file_id);
            pending_len += needed;
        }
        if !pending.is_empty() {
            builder.push_bundle(&mut pending, &mut pending_len)?;
        }
        Ok(Self {
            regions: builder.regions,
            block_size,
            total_blocks: builder.next_block,
            total_bytes: manifest.total_bytes(),
        })
    }

    pub fn block_size(&self) -> u32 {
        self.block_size
    }

    pub fn total_blocks(&self) -> u32 {
        self.total_blocks
    }

    /// Sum of file sizes (bundle tables excluded).
    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub fn block(&self, index: u32) -> Result<BlockDesc, ProtocolError> {
        let out_of_range = ProtocolError::BlockOutOfRange {
            index,
            total: self.total_blocks,
        };
        if index >= self.total_blocks {
            return Err(out_of_range);
        }
        let position = self.regions.partition_point(|(first, _)| *first <= index);
        let Some((first, region)) = position.checked_sub(1).and_then(|p| self.regions.get(p))
        else {
            return Err(out_of_range);
        };
        Ok(match region {
            Region::File { file_id, size } => {
                let offset = u64::from(index - first) * u64::from(self.block_size);
                let payload_len = (size - offset).min(u64::from(self.block_size)) as u32;
                BlockDesc {
                    index,
                    payload_len,
                    layout: BlockLayout::File {
                        file_id: *file_id,
                        offset,
                    },
                }
            }
            Region::Bundle { file_ids, payload } => BlockDesc {
                index,
                payload_len: *payload,
                layout: BlockLayout::Bundle {
                    file_ids: file_ids.clone(),
                },
            },
        })
    }

    /// File bytes carried by a block, without bundle table overhead.
    pub fn content_len(&self, index: u32) -> u64 {
        match self.block(index) {
            Ok(block) => match &block.layout {
                BlockLayout::File { .. } => u64::from(block.payload_len),
                BlockLayout::Bundle { file_ids } => u64::from(block.payload_len)
                    .saturating_sub((BUNDLE_PREFIX + BUNDLE_ENTRY * file_ids.len()) as u64),
            },
            Err(_) => 0,
        }
    }
}

#[derive(Default)]
struct PlanBuilder {
    regions: Vec<(u32, Region)>,
    next_block: u32,
}

impl PlanBuilder {
    fn push(&mut self, region: Region, blocks: u32) -> Result<(), ProtocolError> {
        self.regions.push((self.next_block, region));
        self.next_block = self
            .next_block
            .checked_add(blocks)
            .ok_or(ProtocolError::TransferTooLarge)?;
        Ok(())
    }

    fn push_bundle(
        &mut self,
        pending: &mut Vec<u32>,
        pending_len: &mut usize,
    ) -> Result<(), ProtocolError> {
        let payload = u32::try_from(*pending_len).map_err(|_| ProtocolError::TransferTooLarge)?;
        let file_ids: Arc<[u32]> = std::mem::take(pending).into();
        *pending_len = BUNDLE_PREFIX;
        self.push(Region::Bundle { file_ids, payload }, 1)
    }
}

/// Writes a bundle slab in place: the caller provides each file's bytes through
/// `fill`, which receives the destination slice for that file.
pub fn encode_bundle<E>(
    manifest: &Manifest,
    file_ids: &[u32],
    out: &mut [u8],
    mut fill: impl FnMut(u32, &mut [u8]) -> Result<(), E>,
) -> Result<(), BundleEncodeError<E>> {
    let table_len = BUNDLE_PREFIX + BUNDLE_ENTRY * file_ids.len();
    if out.len() < table_len {
        return Err(BundleEncodeError::Layout);
    }
    let (table, mut data) = out.split_at_mut(table_len);
    let (prefix, entries) = table.split_at_mut(BUNDLE_PREFIX);
    prefix.copy_from_slice(&(file_ids.len() as u32).to_le_bytes());
    for (file_id, entry) in file_ids
        .iter()
        .zip(entries.as_chunks_mut::<BUNDLE_ENTRY>().0)
    {
        let size = manifest
            .files
            .get(*file_id as usize)
            .map(|file| file.size as usize)
            .filter(|size| *size <= data.len())
            .ok_or(BundleEncodeError::Layout)?;
        let (body, rest) = data.split_at_mut(size);
        fill(*file_id, body).map_err(BundleEncodeError::Fill)?;
        entry[..4].copy_from_slice(&file_id.to_le_bytes());
        entry[4..8].copy_from_slice(&(size as u32).to_le_bytes());
        entry[8..].copy_from_slice(&hash_block(body));
        data = rest;
    }
    Ok(())
}

/// Why a bundle could not be encoded.
#[derive(Debug)]
pub enum BundleEncodeError<E> {
    /// The slab and the manifest disagree.
    Layout,
    /// The caller could not supply a file's bytes.
    Fill(E),
}

/// One file inside a decoded bundle slab.
#[derive(Debug, PartialEq, Eq)]
pub struct BundledFile<'a> {
    pub file_id: u32,
    pub data: &'a [u8],
    pub digest: Digest,
}

/// Parses a bundle slab and verifies every file against the plan, the manifest
/// and its own BLAKE3 digest.
pub fn decode_bundle<'a>(
    manifest: &Manifest,
    file_ids: &[u32],
    payload: &'a [u8],
) -> Result<Vec<BundledFile<'a>>, ProtocolError> {
    let (prefix, rest) = payload
        .split_first_chunk::<BUNDLE_PREFIX>()
        .ok_or(ProtocolError::MalformedBundle("truncated prefix"))?;
    if u32::from_le_bytes(*prefix) as usize != file_ids.len() {
        return Err(ProtocolError::MalformedBundle("entry count"));
    }
    let (table, mut data) = rest
        .split_at_checked(BUNDLE_ENTRY * file_ids.len())
        .ok_or(ProtocolError::MalformedBundle("truncated table"))?;
    let mut files = Vec::with_capacity(file_ids.len());
    for (expected_id, entry) in file_ids.iter().zip(table.as_chunks::<BUNDLE_ENTRY>().0) {
        let malformed = ProtocolError::MalformedBundle("truncated entry");
        let (id, tail) = entry.split_first_chunk::<4>().ok_or(malformed.clone())?;
        let (len, digest) = tail.split_first_chunk::<4>().ok_or(malformed.clone())?;
        let digest: Digest = digest.try_into().map_err(|_| malformed)?;
        let len = u32::from_le_bytes(*len);
        let size = manifest
            .files
            .get(*expected_id as usize)
            .map(|file| file.size);
        if u32::from_le_bytes(*id) != *expected_id || size != Some(u64::from(len)) {
            return Err(ProtocolError::MalformedBundle(
                "entry does not match manifest",
            ));
        }
        let (body, remaining) = data
            .split_at_checked(len as usize)
            .ok_or(ProtocolError::MalformedBundle("truncated data"))?;
        if hash_block(body) != digest {
            return Err(ProtocolError::MalformedBundle("file digest"));
        }
        files.push(BundledFile {
            file_id: *expected_id,
            data: body,
            digest,
        });
        data = remaining;
    }
    if data.is_empty() {
        Ok(files)
    } else {
        Err(ProtocolError::MalformedBundle("trailing bytes"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BLOCK_SIZE, FileEntry, MIN_BLOCK_SIZE};

    const LARGE: u32 = BLOCK_SIZE as u32;
    const SMALL: u32 = MIN_BLOCK_SIZE as u32;

    fn manifest(sizes: &[u64]) -> Manifest {
        Manifest {
            content: Default::default(),
            files: sizes
                .iter()
                .enumerate()
                .map(|(index, size)| FileEntry {
                    path: format!("f{index}"),
                    size: *size,
                    modified_ms: 0,
                })
                .collect(),
            empty_dirs: vec![],
        }
    }

    #[test]
    fn plan_covers_every_byte_once() -> Result<(), ProtocolError> {
        for size in [SMALL, 2 * SMALL, LARGE] {
            covers_every_byte_once(size)?;
        }
        for size in [0, SMALL / 2, SMALL + 1, 2 * LARGE] {
            assert!(TransferPlan::new(&manifest(&[1]), size).is_err());
        }
        Ok(())
    }

    fn covers_every_byte_once(block_size: u32) -> Result<(), ProtocolError> {
        let block = u64::from(block_size);
        let manifest = manifest(&[
            0,
            10,
            block / 2,
            3 * block + 1,
            block / 2 - 1,
            block / 2 - 1,
            block,
        ]);
        let plan = TransferPlan::new(&manifest, block_size)?;
        let mut seen = vec![0u64; manifest.files.len()];
        for index in 0..plan.total_blocks() {
            let desc = plan.block(index)?;
            assert!(desc.payload_len <= block_size);
            match desc.layout {
                BlockLayout::File { file_id, offset } => {
                    assert_eq!(offset, seen[file_id as usize]);
                    seen[file_id as usize] += u64::from(desc.payload_len);
                }
                BlockLayout::Bundle { file_ids } => {
                    for id in file_ids.iter() {
                        seen[*id as usize] += manifest.files[*id as usize].size;
                    }
                }
            }
        }
        let sizes: Vec<u64> = manifest.files.iter().map(|file| file.size).collect();
        assert_eq!(seen, sizes);
        let content: u64 = (0..plan.total_blocks())
            .map(|index| plan.content_len(index))
            .sum();
        assert_eq!(content, manifest.total_bytes());
        assert!(plan.block(plan.total_blocks()).is_err());
        Ok(())
    }

    #[test]
    fn a_thousand_small_files_fit_in_a_few_slabs() -> Result<(), ProtocolError> {
        let plan = TransferPlan::new(&manifest(&vec![256 * 1024; 1000]), LARGE)?;
        assert_eq!(plan.total_blocks(), 1000u32.div_ceil(15));
        Ok(())
    }

    #[test]
    fn terabyte_offsets_do_not_overflow() -> Result<(), ProtocolError> {
        let size = 8 * 1024u64.pow(4) + 5;
        let plan = TransferPlan::new(&manifest(&[size]), LARGE)?;
        let last = plan.block(plan.total_blocks() - 1)?;
        assert_eq!(last.payload_len, 5);
        assert_eq!(
            last.layout,
            BlockLayout::File {
                file_id: 0,
                offset: size - 5
            }
        );
        Ok(())
    }

    #[test]
    fn bundle_round_trip_and_tamper() -> Result<(), ProtocolError> {
        let manifest = manifest(&[3, 0, 5]);
        let plan = TransferPlan::new(&manifest, SMALL)?;
        let block = plan.block(0)?;
        let mut slab = vec![0u8; block.payload_len as usize];
        encode_bundle::<()>(&manifest, &[0, 1, 2], &mut slab, |id, out| {
            out.fill(id as u8 + 1);
            Ok(())
        })
        .map_err(|_| ProtocolError::MalformedBundle("encode"))?;
        let files = decode_bundle(&manifest, &[0, 1, 2], &slab)?;
        assert_eq!(files[0].data, [1, 1, 1]);
        assert_eq!(files[2].data, [3; 5]);
        let last = slab.len() - 1;
        slab[last] ^= 1;
        assert!(decode_bundle(&manifest, &[0, 1, 2], &slab).is_err());
        assert!(decode_bundle(&manifest, &[0, 1, 2], &slab[..50]).is_err());
        assert!(decode_bundle(&manifest, &[0, 1], &slab).is_err());
        Ok(())
    }
}
