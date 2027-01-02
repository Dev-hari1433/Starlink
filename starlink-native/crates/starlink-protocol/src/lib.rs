//! Starlink wire protocol: framing, block planning, integrity, resume bitmaps
//! and the device-identity handshake. This crate performs no I/O.

pub mod bitset;
mod bounded;
pub mod control;
pub mod error;
pub mod frame;
pub mod identity;
pub mod integrity;
pub mod manifest;
pub mod plan;

pub use bitset::BlockBitSet;
pub use control::{ControlFrame, Intent, TransferId};
pub use error::ProtocolError;
pub use frame::{BlockKind, DATA_HEADER_LEN, DIGEST_LEN, DataHeader};
pub use identity::{DeviceId, DeviceIdentity, Handshake, HandshakeRole, PeerAuth, derive_sas};
pub use integrity::{Digest, DigestLedger, hash_block, root_hash};
pub use manifest::{ContentKind, FileEntry, Manifest};
pub use plan::{BlockDesc, BlockLayout, TransferPlan};

/// Application protocol identifier used by both transports.
pub const ALPN: &[u8] = b"/starlink/1";
/// Protocol version carried in `Hello`.
pub const PROTOCOL_VERSION: u16 = 1;
/// Logical block and slab size: 4 MiB.
pub const BLOCK_SIZE: usize = 4 * 1024 * 1024;
/// Files strictly smaller than this are packed into bundle slabs.
pub const BUNDLE_THRESHOLD: u64 = 2 * 1024 * 1024;
