use starlink_discovery::DiscoveryError;
use starlink_protocol::ProtocolError;
use starlink_storage::StorageError;
use starlink_transport::TransportError;
use thiserror::Error;

use crate::TransferState;

/// Why a transfer failed. Part of [`TransferState::Failed`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum TransferError {
    #[error("the connection was lost: {0}")]
    ConnectionLost(String),
    #[error("the peer could not be reached: {0}")]
    Unreachable(String),
    #[error("the peer declined: {0}")]
    Rejected(String),
    #[error("the verification codes did not match")]
    VerificationFailed,
    #[error("not enough free space: {needed} bytes needed, {available} available")]
    DiskFull { needed: u64, available: u64 },
    #[error("a file changed while it was being sent: {0}")]
    SourceChanged(String),
    #[error("integrity check failed: {0}")]
    Integrity(String),
    #[error("storage: {0}")]
    Storage(String),
    #[error("protocol: {0}")]
    Protocol(String),
    #[error("the peer reported: {0}")]
    Remote(String),
}

impl TransferError {
    /// Whether `retry` can continue from the checkpoint.
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::ConnectionLost(_)
                | Self::Unreachable(_)
                | Self::Storage(_)
                | Self::DiskFull { .. }
                | Self::Remote(_)
        )
    }
}

impl From<StorageError> for TransferError {
    fn from(error: StorageError) -> Self {
        match error {
            StorageError::InsufficientSpace { needed, available } => {
                Self::DiskFull { needed, available }
            }
            StorageError::SourceChanged(path) => Self::SourceChanged(path.display().to_string()),
            StorageError::Protocol(error) => error.into(),
            other => Self::Storage(other.to_string()),
        }
    }
}

impl From<ProtocolError> for TransferError {
    fn from(error: ProtocolError) -> Self {
        Self::Protocol(error.to_string())
    }
}

/// Errors returned directly by [`crate::StarlinkNode`] methods.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("unknown transfer {0}")]
    UnknownTransfer(String),
    #[error("cannot go from {from:?} to {to:?}")]
    IllegalTransition {
        from: TransferState,
        to: TransferState,
    },
    #[error("{0} is not possible right now")]
    NotApplicable(&'static str),
    #[error("no nearby device matches {0}")]
    PeerNotFound(String),
    #[error("not the address of a relay: {0}")]
    InvalidRelay(String),
    /// Every way to look for it was tried.
    #[error("no device shows this code right now: check the 6 characters, or ask for a new code")]
    CodeNotFound,
    /// The internet could not be asked.
    #[error("no device on this network shows this code, and there is no internet to look further")]
    CodeNotNearby,
    #[error("this is the code of this device: enter it on the other one")]
    OwnCode,
    #[error("the other device wants to send files with this code, not to receive any")]
    CodeIsForReceiving,
    #[error("the other device waits for files with this code: choose what to send")]
    CodeIsForSending,
    #[error("nearby discovery is turned off")]
    DiscoveryDisabled,
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error(transparent)]
    Discovery(#[from] DiscoveryError),
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
}
