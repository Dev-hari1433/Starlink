//! The Starlink engine: one [`StarlinkNode`] per device, one authoritative
//! state machine per transfer.
//!
//! The public API uses only owned, flat types and broadcast streams, so that a
//! foreign-function layer can expose it without adapters.

pub mod api;
pub mod error;
pub mod fsm;
mod link;
mod node;
mod receive;
mod send;
mod telemetry;
mod transfer;

pub use api::{
    AcceptPolicy, Direction, NearbyDevice, NodeConfig, NodeEvent, PeerTarget, ShareInfo,
    TransferSnapshot,
};
pub use error::{CoreError, TransferError};
pub use fsm::TransferState;
pub use node::StarlinkNode;
pub use starlink_storage::{MemoryProfile, PayloadSource, SlabPoolStats};
pub use starlink_transport::{RelayPolicy, TransportKind, TransportMode};
pub use telemetry::TelemetryEvent;
