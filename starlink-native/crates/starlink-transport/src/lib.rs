//! Two encrypted engines behind one session interface:
//!
//! * [`tcp`] — parallel kernel TCP lanes with mutual TLS 1.3, for local networks;
//! * [`quic`] — `iroh` QUIC multipath with hole punching and relay fallback.
//!
//! [`TransportRouter`] picks between them.

pub mod control_io;
pub mod error;
pub mod lane;
pub mod quic;
pub mod router;
pub mod session;
pub mod tcp;
pub mod tls;

pub use control_io::{ControlRx, ControlTx};
pub use error::TransportError;
pub use lane::{LaneRx, LaneTx};
pub use quic::{NatMapping, QuicDiagnosis, QuicWindows};
pub use router::{RouterConfig, TransportRouter};
pub use session::{
    AuthenticatedSession, PathInfo, PeerAddr, RelayPolicy, TransportKind, TransportMode,
    TransportSession,
};

/// Lanes a session may use.
pub const MAX_LANES: usize = 8;

/// Installs the process-wide `aws-lc-rs` TLS provider. Safe to call repeatedly.
pub fn install_crypto_provider() {
    // An error only means that a provider is already installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}
