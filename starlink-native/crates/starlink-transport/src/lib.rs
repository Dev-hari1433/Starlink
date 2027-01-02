//! Two encrypted engines behind one session interface:
//!
//! * [`tcp`] — parallel kernel TCP lanes with mutual TLS 1.3, for local networks;
//! * [`quic`] — `iroh` QUIC multipath with hole punching and relay fallback.
//!
//! [`TransportRouter`] picks between them.

pub mod adb;
mod congestion;
pub mod control_io;
pub mod error;
mod extra;
pub mod lane;
pub mod quic;
pub mod router;
pub mod session;
pub mod tcp;
pub mod tcp_info;
pub mod timer;
pub mod tls;

pub use control_io::{ControlRx, ControlTx};
pub use error::TransportError;
pub use extra::ExtraNetwork;
pub use lane::{LaneRx, LaneTx};
pub use quic::{ExtraEndpoint, NatMapping, QuicDiagnosis, QuicWindows};
pub use router::{Dialed, RouterConfig, TransportRouter};
pub use session::{
    AuthenticatedSession, Losses, PathInfo, PeerAddr, RelayPolicy, TransportKind, TransportMode,
    TransportSession, is_relay_url,
};
pub use tcp_info::TcpHealth;
pub use timer::PreciseTimers;

/// Lanes a session may use.
pub const MAX_LANES: usize = 8;
/// More parallel QUIC streams than this only add overhead.
pub const MAX_QUIC_LANES: usize = 4;

/// Installs the process-wide `aws-lc-rs` TLS provider. Safe to call repeatedly.
pub fn install_crypto_provider() {
    // An error only means that a provider is already installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}
