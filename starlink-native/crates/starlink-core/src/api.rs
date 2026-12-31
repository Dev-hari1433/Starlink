use std::path::PathBuf;

use starlink_protocol::ContentKind;
use starlink_transport::{RelayPolicy, TransportKind, TransportMode};

use crate::{RuntimeProfile, TelemetryEvent, TransferState};

/// What to do with offers from other devices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AcceptPolicy {
    /// Emit [`NodeEvent::OfferReceived`] and wait for `accept` or `reject`.
    #[default]
    Ask,
    /// Accept offers from trusted devices, ask about all others.
    AcceptTrusted,
    AcceptAll,
}

/// Start-up settings of a node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeConfig {
    /// Name shown to other people.
    pub device_name: String,
    /// Holds the identity and checkpoints. Must be private to the user.
    pub state_dir: PathBuf,
    pub download_dir: PathBuf,
    pub mode: TransportMode,
    /// Parallel data lanes, 1 to 8.
    pub lanes: u32,
    /// `0` picks a free port.
    pub lan_port: u16,
    pub profile: RuntimeProfile,
    pub relays: RelayPolicy,
    /// Announce this device and browse for others on the local network.
    pub discovery: bool,
    /// Also reachable from the same machine.
    pub advertise_loopback: bool,
    pub accept: AcceptPolicy,
    /// Do not wait for people to compare codes. The code is still reported.
    pub auto_confirm_sas: bool,
    /// Verify received data but do not store it. For wire benchmarks.
    pub discard_received: bool,
    /// How long a dropped transfer keeps trying before it fails.
    pub reconnect_window_ms: u64,
    /// Unfinished transfers older than this are removed at start-up.
    pub checkpoint_ttl_hours: u32,
    /// Flips one bit of this block, once, after it was hashed.
    #[cfg(feature = "fault-injection")]
    pub corrupt_block_once: Option<u32>,
}

impl NodeConfig {
    pub fn new(
        device_name: impl Into<String>,
        state_dir: impl Into<PathBuf>,
        download_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            device_name: device_name.into(),
            state_dir: state_dir.into(),
            download_dir: download_dir.into(),
            mode: TransportMode::Auto,
            lanes: 4,
            lan_port: 0,
            profile: RuntimeProfile::Desktop,
            relays: RelayPolicy::Public,
            discovery: true,
            advertise_loopback: false,
            accept: AcceptPolicy::Ask,
            auto_confirm_sas: false,
            discard_received: false,
            reconnect_window_ms: 60_000,
            checkpoint_ttl_hours: 24 * 7,
            #[cfg(feature = "fault-injection")]
            corrupt_block_once: None,
        }
    }
}

/// Another device, as named by the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerTarget {
    /// A `starlink1:` ticket. Needs no code comparison.
    Ticket(String),
    /// A 6-character code shown by a device on the same network.
    Code(String),
    /// The id of a device from the nearby list.
    Nearby(String),
}

/// Returned by `share`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareInfo {
    pub transfer_id: String,
    pub ticket: String,
    /// Works on the same local network only.
    pub code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Send,
    Receive,
}

/// A device seen on the local network.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NearbyDevice {
    pub device_id: String,
    pub name: String,
    pub addresses: Vec<String>,
    pub protocol_version: u16,
}

/// Everything a user interface needs to react to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeEvent {
    StateChanged {
        transfer_id: String,
        direction: Direction,
        state: TransferState,
    },
    /// Call `accept` or `reject`.
    OfferReceived {
        transfer_id: String,
        peer_id: String,
        peer_name: String,
        file_count: u32,
        total_bytes: u64,
        /// Up to ten paths.
        preview: Vec<String>,
    },
    /// Both screens must show the same code. Call `confirm_sas` when
    /// `needs_confirmation` is set.
    SasChallenge {
        transfer_id: String,
        peer_id: String,
        peer_name: String,
        code: String,
        needs_confirmation: bool,
    },
    /// The connection moved to another kind of path, for example from a relay to
    /// a direct one.
    PathChanged {
        transfer_id: String,
        previous: TransportKind,
        current: TransportKind,
    },
    PeerDiscovered(NearbyDevice),
    PeerUpdated(NearbyDevice),
    PeerLost {
        device_id: String,
    },
}

/// Complete view of one transfer at one moment.
#[derive(Debug, Clone, PartialEq)]
pub struct TransferSnapshot {
    pub transfer_id: String,
    pub direction: Direction,
    pub state: TransferState,
    pub peer_id: Option<String>,
    pub peer_name: Option<String>,
    pub transport: Option<TransportKind>,
    pub file_count: u32,
    pub total_bytes: u64,
    /// Bytes verified by the receiver, including resumed ones.
    pub verified_bytes: u64,
    /// Payload bytes this device moved over the wire, including resends.
    pub wire_bytes: u64,
    /// Verified bytes that an earlier session had already delivered.
    pub resumed_bytes: u64,
    pub total_blocks: u32,
    pub verified_blocks: u32,
    /// Blocks that failed verification and were requested again.
    pub corrupt_blocks: u32,
    pub resent_blocks: u32,
    /// From the first payload byte to the last verified block, without pauses.
    pub transfer_ms: f64,
    /// Checking the root hash.
    pub verify_ms: f64,
    /// Flushing files to the device and renaming them.
    pub finalize_ms: f64,
    pub root_hash: Option<String>,
    pub saved_paths: Vec<String>,
    /// Files, or something from the sender's clipboard.
    pub content: ContentKind,
    /// The first file names.
    pub preview: Vec<String>,
    /// 4-digit code to compare with the other device, once known.
    pub sas_code: Option<String>,
    /// Waiting for [`crate::StarlinkNode::confirm_sas`].
    pub awaiting_sas: bool,
    /// Waiting for [`crate::StarlinkNode::accept`] or `reject`.
    pub awaiting_accept: bool,
}

/// One file of a transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferFile {
    pub path: String,
    pub size: u64,
}

impl TransferSnapshot {
    /// Average payload rate of this session in Gbit/s.
    pub fn average_gbps(&self) -> f64 {
        let bytes = self.verified_bytes.saturating_sub(self.resumed_bytes);
        if self.transfer_ms > 0.0 {
            bytes as f64 * 8.0 / self.transfer_ms / 1e6
        } else {
            0.0
        }
    }
}

impl TelemetryEvent {
    /// Speed over the last second in Gbit/s.
    pub fn gbps(&self) -> f64 {
        self.bytes_per_sec as f64 * 8.0 / 1e9
    }

    /// Speed over the last second in Mbit/s.
    pub fn mbps(&self) -> f64 {
        self.bytes_per_sec as f64 * 8.0 / 1e6
    }

    /// Speed over the last second in MB/s.
    pub fn megabytes_per_sec(&self) -> f64 {
        self.bytes_per_sec as f64 / 1e6
    }
}
