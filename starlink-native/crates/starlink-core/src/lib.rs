//! The Starlink engine: one [`StarlinkNode`] per device, one authoritative
//! state machine per transfer.
//!
//! The public API uses only owned, flat types and broadcast streams, so that a
//! foreign-function layer can expose it without adapters.

pub mod api;
mod doctor;
pub mod error;
pub mod fsm;
mod link;
mod node;
mod profile;
mod receive;
mod send;
mod telemetry;
mod transfer;

pub use api::{
    AcceptPolicy, Direction, NearbyDevice, NodeConfig, NodeEvent, PeerTarget, ShareInfo,
    TransferFile, TransferSnapshot,
};
pub use doctor::{AdapterReport, DoctorReport};
pub use error::{CoreError, TransferError};
pub use fsm::TransferState;
pub use node::StarlinkNode;
pub use profile::RuntimeProfile;
pub use starlink_discovery::nic::AdapterKind;
pub use starlink_protocol::ContentKind;
pub use starlink_storage::{PayloadSource, SlabPoolStats, TrustedPeer};
pub use starlink_transport::{NatMapping, RelayPolicy, TransportKind, TransportMode};
pub use telemetry::TelemetryEvent;
