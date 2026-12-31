use starlink_protocol::ProtocolError;
use thiserror::Error;

/// Discovery-layer failures.
#[derive(Debug, Error)]
pub enum DiscoveryError {
    #[error("mDNS: {0}")]
    Mdns(String),
    #[error("not a valid Starlink ticket: {0}")]
    InvalidTicket(&'static str),
    #[error("a pairing code has 6 letters or digits, without I, O, 0 and 1")]
    InvalidCode,
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
}
