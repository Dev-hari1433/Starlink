use std::io;

use starlink_protocol::ProtocolError;
use thiserror::Error;

/// Transport-layer failures.
#[derive(Debug, Error)]
pub enum TransportError {
    #[error("network: {0}")]
    Io(#[from] io::Error),
    #[error("TLS: {0}")]
    Tls(String),
    #[error("QUIC: {0}")]
    Quic(String),
    #[error("the peer closed the connection")]
    Closed,
    #[error("timed out while {0}")]
    Timeout(&'static str),
    #[error("no route to the peer: {0}")]
    Unreachable(String),
    #[error("{0} is disabled on this device")]
    Disabled(&'static str),
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
}

impl TransportError {
    pub(crate) fn quic(error: impl std::fmt::Display) -> Self {
        Self::Quic(error.to_string())
    }

    pub(crate) fn tls(error: impl std::fmt::Display) -> Self {
        Self::Tls(error.to_string())
    }
}
