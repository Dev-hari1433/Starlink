//! The Starlink engine: one [`StarlinkNode`] per device, one authoritative
//! state machine per transfer.
//!
//! The public API uses only owned, flat types and broadcast streams, so that a
//! foreign-function layer can expose it without adapters.

pub mod api;
mod bonding;
mod codes;
mod compress;
mod doctor;
pub mod error;
pub mod fsm;
mod link;
mod meter;
mod node;
mod profile;
mod profiler;
mod ramp;
mod receive;
mod reorder;
mod send;
mod telemetry;
mod transfer;

pub use api::{
    AcceptPolicy, CodeReach, CodeSearchStage, Direction, FoundCode, InboxInfo, NearbyDevice,
    NodeConfig, NodeEvent, PeerTarget, ShareInfo, TransferFile, TransferSnapshot, default_relays,
    parse_relay_url,
};
pub use doctor::{AdapterReport, DoctorReport};
pub use error::{CoreError, TransferError};
pub use fsm::TransferState;
pub use node::{SPEED_TEST_BYTES, StarlinkNode};
pub use profile::RuntimeProfile;
pub use profiler::LAN_BLOCKED_HINT;
pub use starlink_discovery::{CodeKind, WifiLink, nic::AdapterKind, nic::links, wifi_link};
pub use starlink_protocol::ContentKind;
pub use starlink_storage::{
    Document, DocumentAccess, PayloadSource, SlabPoolStats, TrustedPeer, WriteSpeed,
    set_direct_opener, set_document_access,
};
pub use starlink_transport::{ExtraNetwork, NatMapping, RelayPolicy, TransportKind, TransportMode};
pub use telemetry::{PathTelemetry, TelemetryEvent};
