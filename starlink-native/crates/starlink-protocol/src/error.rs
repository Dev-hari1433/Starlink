use thiserror::Error;

/// Everything that can go wrong while encoding, decoding or validating protocol data.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    #[error("malformed control frame: {0}")]
    Codec(String),
    #[error("control frame of {size} bytes exceeds the {limit} byte limit")]
    FrameTooLarge { size: usize, limit: usize },
    #[error("unknown data frame kind {0:#04x}")]
    UnknownKind(u8),
    #[error("data header does not match the transfer plan: {0}")]
    HeaderMismatch(&'static str),
    #[error("block index {index} is out of range (total {total})")]
    BlockOutOfRange { index: u32, total: u32 },
    #[error("malformed bundle slab: {0}")]
    MalformedBundle(&'static str),
    #[error("invalid manifest: {0}")]
    InvalidManifest(String),
    #[error("unsupported block size {0}")]
    BadBlockSize(u32),
    #[error("transfer is too large to be addressed")]
    TransferTooLarge,
    #[error("the other device runs a different version of Starlink (protocol {0}); update both")]
    UnsupportedVersion(u16),
    #[error("peer authentication failed: {0}")]
    AuthFailed(&'static str),
    #[error("cryptographic operation failed: {0}")]
    Crypto(&'static str),
    #[error("resume bitmap is inconsistent with the transfer")]
    BitSetMismatch,
}
