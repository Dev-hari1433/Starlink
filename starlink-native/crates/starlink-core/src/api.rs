use std::path::PathBuf;

use starlink_discovery::{BEACON_PORT, CodeKind};
use starlink_protocol::ContentKind;
use starlink_transport::{RelayPolicy, TransportKind, TransportMode};

use crate::{CoreError, RuntimeProfile, TelemetryEvent, TransferState};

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

/// Relay of this build: `STARLINK_DEFAULT_RELAY_URL` at compile time, or the
/// public relays.
pub fn default_relays() -> RelayPolicy {
    match option_env!("STARLINK_DEFAULT_RELAY_URL") {
        Some(url) if !url.trim().is_empty() => RelayPolicy::Custom(vec![url.trim().to_owned()]),
        _ => RelayPolicy::Public,
    }
}

/// Completes what people type for their own relay, such as `relay.example.com`.
/// Plain HTTP is for test relays at a numeric address only.
pub fn parse_relay_url(text: &str) -> Result<String, CoreError> {
    let text = text.trim();
    let url = if text.contains("://") {
        text.to_owned()
    } else {
        format!("https://{text}")
    };
    let host = url
        .strip_prefix("https://")
        .or_else(|| {
            url.strip_prefix("http://").filter(|rest| {
                rest.starts_with(|first: char| first.is_ascii_digit() || first == '[')
            })
        })
        .and_then(|rest| rest.split(['/', ':']).next())
        .unwrap_or_default();
    let complete = host.contains('.') || host.starts_with('[') || host == "localhost";
    let plain = !url.contains(['?', '#', '@']) && !url.contains(char::is_whitespace);
    (complete && plain && starlink_transport::is_relay_url(&url))
        .then_some(url)
        .ok_or_else(|| CoreError::InvalidRelay(text.to_owned()))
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
    /// Address of a service that finds codes over the internet. `None` uses the
    /// one beside your own relay. With the public relays, the public board of
    /// the same operator is used as well.
    pub rendezvous: Option<String>,
    /// Announce this device and browse for others on the local network.
    pub discovery: bool,
    /// Use mDNS for that.
    pub mdns: bool,
    /// Use plain UDP packets on this port for that, as many networks block
    /// mDNS. `None` turns it off.
    pub beacon_port: Option<u16>,
    /// Use every network between two devices at once, such as Wi-Fi and a USB
    /// cable.
    pub bonding: bool,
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
    /// The lane that sends this block hangs for some seconds, as after losses
    /// on a bad Wi-Fi.
    #[cfg(feature = "fault-injection")]
    pub stall_block_once: Option<u32>,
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
            relays: default_relays(),
            rendezvous: None,
            discovery: true,
            mdns: true,
            beacon_port: Some(BEACON_PORT),
            bonding: true,
            advertise_loopback: false,
            accept: AcceptPolicy::Ask,
            auto_confirm_sas: false,
            discard_received: false,
            reconnect_window_ms: 60_000,
            checkpoint_ttl_hours: 24 * 7,
            #[cfg(feature = "fault-injection")]
            corrupt_block_once: None,
            #[cfg(feature = "fault-injection")]
            stall_block_once: None,
        }
    }
}

/// Another device, as named by the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerTarget {
    /// A `starlink1:` ticket. Needs no code comparison.
    Ticket(String),
    /// A 6-character code shown by another device, nearby or anywhere.
    Code(String),
    /// The id of a device from the nearby list.
    Nearby(String),
}

/// Returned by `share`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareInfo {
    pub transfer_id: String,
    pub ticket: String,
    /// Works nearby at once; see [`NodeEvent::CodeReachChanged`] for the rest.
    pub code: Option<String>,
}

/// Ways for others to send files to this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboxInfo {
    pub code: Option<String>,
    pub ticket: String,
}

/// From where a code of this device can be found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeReach {
    /// On the local network; the internet follows in a moment.
    Publishing,
    /// Only on the local network, because there is no internet.
    LocalNetwork,
    Anywhere,
}

/// Where a code is being looked up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeSearchStage {
    LocalNetwork,
    /// On the internet as well.
    Internet,
}

/// The device that shows a code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundCode {
    pub code: String,
    pub kind: CodeKind,
    pub device_id: String,
    pub device_name: String,
    /// Found over the internet, not on the local network.
    pub online: bool,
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
    /// A code of this device can now be found from elsewhere, or no longer.
    CodeReachChanged {
        code: String,
        reach: CodeReach,
    },
    /// Progress of looking up a code that was entered here.
    CodeSearch {
        code: String,
        stage: CodeSearchStage,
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
    /// The networks that carried it so far, such as `Wi-Fi` and `USB`.
    pub networks: Vec<String>,
    /// Measures the connection; nothing is read from or written to a disk.
    pub speed_test: bool,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_addresses_are_completed_and_checked() {
        for (typed, expected) in [
            (" relay.example.com ", "https://relay.example.com"),
            ("https://relay.example.com/", "https://relay.example.com/"),
            ("http://127.0.0.1:3340", "http://127.0.0.1:3340"),
        ] {
            assert_eq!(parse_relay_url(typed).ok().as_deref(), Some(expected));
        }
        for bad in [
            "",
            "relay",
            "https://",
            "http://relay.example.com",
            "ftp://relay.example.com",
            "https://user@relay.example.com",
            "https://relay.example.com/?token=a",
            "my relay.example.com",
        ] {
            assert!(parse_relay_url(bad).is_err(), "{bad}");
        }
    }
}
