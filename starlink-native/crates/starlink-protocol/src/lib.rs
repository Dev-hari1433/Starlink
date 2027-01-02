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
/// The same for a second connection that a device makes through another network
/// under a temporary name. Who it is, the handshake on top proves.
pub const BOND_ALPN: &[u8] = b"/starlink-bond/1";
/// Protocol version carried in `Hello`.
pub const PROTOCOL_VERSION: u16 = 3;
/// Largest logical block: 4 MiB, used between computers.
pub const BLOCK_SIZE: usize = 4 * 1024 * 1024;
/// Smallest logical block: 1 MiB, used whenever a phone takes part.
pub const MIN_BLOCK_SIZE: usize = 1024 * 1024;

/// Whether both peers may agree on this block size.
pub fn is_block_size(size: u32) -> bool {
    size.is_power_of_two() && (MIN_BLOCK_SIZE..=BLOCK_SIZE).contains(&(size as usize))
}
