use crate::{BLOCK_SIZE, BlockDesc, BlockLayout, ProtocolError};

/// Fixed length of the binary data header.
pub const DATA_HEADER_LEN: usize = 24;
/// Length of the BLAKE3 trailer that follows every payload.
pub const DIGEST_LEN: usize = 32;
/// `file_id` used by bundle slabs, which carry many files.
pub const BUNDLE_FILE_ID: u32 = u32::MAX;
/// Flag bit: a 32-byte BLAKE3 digest of the payload follows the payload.
pub const FLAG_DIGEST_TRAILER: u8 = 0b0000_0001;
/// Flag bit: this block answers a `BlockResendRequest`.
pub const FLAG_RETRANSMIT: u8 = 0b0000_0010;
/// Flag bit: the payload is `[wire_len u32][LZ4 block]`. Header and digest
/// still describe the original bytes.
pub const FLAG_COMPRESSED: u8 = 0b0000_0100;

/// What the payload of a data frame contains.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BlockKind {
    /// A contiguous range of one file.
    FileBlock = 0xB1,
    /// Many small files packed together, preceded by an entry table.
    BundleSlab = 0xB2,
}

impl TryFrom<u8> for BlockKind {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, ProtocolError> {
        match value {
            0xB1 => Ok(Self::FileBlock),
            0xB2 => Ok(Self::BundleSlab),
            other => Err(ProtocolError::UnknownKind(other)),
        }
    }
}

/// `[magic_kind u8][flags u8][file_id u32][block_index u32][offset u64][payload_len u32][reserved u16]`,
/// little-endian, 24 bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DataHeader {
    pub kind: BlockKind,
    pub flags: u8,
    pub file_id: u32,
    pub block_index: u32,
    pub offset: u64,
    pub payload_len: u32,
}

impl DataHeader {
    pub fn for_block(block: &BlockDesc, retransmit: bool) -> Self {
        let flags = FLAG_DIGEST_TRAILER | if retransmit { FLAG_RETRANSMIT } else { 0 };
        let (kind, file_id, offset) = match &block.layout {
            BlockLayout::File { file_id, offset } => (BlockKind::FileBlock, *file_id, *offset),
            BlockLayout::Bundle { .. } => (BlockKind::BundleSlab, BUNDLE_FILE_ID, 0),
        };
        Self {
            kind,
            flags,
            file_id,
            block_index: block.index,
            offset,
            payload_len: block.payload_len,
        }
    }

    /// Marks the payload as compressed on the wire.
    pub fn compressed(mut self) -> Self {
        self.flags |= FLAG_COMPRESSED;
        self
    }

    pub fn is_compressed(&self) -> bool {
        self.flags & FLAG_COMPRESSED != 0
    }

    pub fn encode(&self) -> [u8; DATA_HEADER_LEN] {
        let mut out = [0u8; DATA_HEADER_LEN];
        out[0] = self.kind as u8;
        out[1] = self.flags;
        out[2..6].copy_from_slice(&self.file_id.to_le_bytes());
        out[6..10].copy_from_slice(&self.block_index.to_le_bytes());
        out[10..18].copy_from_slice(&self.offset.to_le_bytes());
        out[18..22].copy_from_slice(&self.payload_len.to_le_bytes());
        out
    }

    pub fn decode(raw: &[u8; DATA_HEADER_LEN]) -> Result<Self, ProtocolError> {
        let [
            kind,
            flags,
            f0,
            f1,
            f2,
            f3,
            b0,
            b1,
            b2,
            b3,
            o0,
            o1,
            o2,
            o3,
            o4,
            o5,
            o6,
            o7,
            l0,
            l1,
            l2,
            l3,
            r0,
            r1,
        ] = *raw;
        let header = Self {
            kind: BlockKind::try_from(kind)?,
            flags,
            file_id: u32::from_le_bytes([f0, f1, f2, f3]),
            block_index: u32::from_le_bytes([b0, b1, b2, b3]),
            offset: u64::from_le_bytes([o0, o1, o2, o3, o4, o5, o6, o7]),
            payload_len: u32::from_le_bytes([l0, l1, l2, l3]),
        };
        if header.payload_len as usize > BLOCK_SIZE {
            return Err(ProtocolError::FrameTooLarge {
                size: header.payload_len as usize,
                limit: BLOCK_SIZE,
            });
        }
        if header.flags & FLAG_DIGEST_TRAILER == 0 {
            return Err(ProtocolError::HeaderMismatch("missing digest trailer"));
        }
        let known = FLAG_DIGEST_TRAILER | FLAG_RETRANSMIT | FLAG_COMPRESSED;
        if [r0, r1] != [0, 0] || header.flags & !known != 0 {
            return Err(ProtocolError::HeaderMismatch("reserved bits are set"));
        }
        Ok(header)
    }

    /// Verifies every addressing field against the plan both peers derived from
    /// the manifest, so a peer can never steer a write outside its block.
    pub fn check(&self, block: &BlockDesc) -> Result<(), ProtocolError> {
        let mut expected = Self::for_block(block, false);
        expected.flags = self.flags;
        if *self == expected {
            Ok(())
        } else {
            Err(ProtocolError::HeaderMismatch("addressing"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_is_exactly_24_little_endian_bytes() -> Result<(), ProtocolError> {
        let header = DataHeader {
            kind: BlockKind::FileBlock,
            flags: FLAG_DIGEST_TRAILER,
            file_id: 0x0102_0304,
            block_index: 7,
            offset: 5 * 1024 * 1024 * 1024 * 1024,
            payload_len: BLOCK_SIZE as u32,
        };
        let raw = header.encode();
        assert_eq!(raw.len(), 24);
        assert_eq!(&raw[..6], &[0xB1, 1, 4, 3, 2, 1]);
        assert_eq!(DataHeader::decode(&raw)?, header);
        Ok(())
    }

    #[test]
    fn hostile_headers_are_rejected() {
        let good = DataHeader {
            kind: BlockKind::BundleSlab,
            flags: FLAG_DIGEST_TRAILER,
            file_id: 0,
            block_index: 0,
            offset: 0,
            payload_len: 1,
        }
        .encode();
        let mut bad_kind = good;
        bad_kind[0] = 0;
        assert!(DataHeader::decode(&bad_kind).is_err());
        let mut huge = good;
        huge[18..22].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(DataHeader::decode(&huge).is_err());
        let mut reserved = good;
        reserved[23] = 1;
        assert!(DataHeader::decode(&reserved).is_err());
        let mut unknown_flag = good;
        unknown_flag[1] |= 0b1000_0000;
        assert!(DataHeader::decode(&unknown_flag).is_err());
        let mut no_digest = good;
        no_digest[1] = 0;
        assert!(DataHeader::decode(&no_digest).is_err());
    }
}
