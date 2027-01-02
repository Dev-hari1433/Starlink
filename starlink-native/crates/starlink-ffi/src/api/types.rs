use starlink_core as core;

/// The engine's transfer states, one to one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Pairing,
    Connecting,
    Ready,
    Offering,
    Transferring,
    Paused,
    Reconnecting,
    Verifying,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteKind {
    LanTcp,
    QuicDirect,
    QuicRelay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// LAN first, then QUIC.
    Auto,
    Lan,
    Anywhere,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdapterClass {
    Physical,
    Loopback,
    LinkLocal,
    Virtual,
    Vpn,
    Cellular,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NatKind {
    Unknown,
    Open,
    Consistent,
    PerPeer,
    UdpBlocked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    pub device_name: String,
    pub state_dir: String,
    pub download_dir: String,
    pub mode: Mode,
    /// Use a relay, so that devices find each other over the internet.
    pub internet: bool,
    /// Your own relay. `None` uses the default of this build.
    pub relay_url: Option<String>,
    /// Announce this device and look for others on the local network.
    pub discovery: bool,
}

/// Something to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payload {
    /// A file or folder. Wins over `data`.
    pub path: Option<String>,
    /// File name for `data`.
    pub name: String,
    /// Clipboard text or a screenshot.
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetKind {
    Ticket,
    /// 6 characters, nearby or from anywhere.
    Code,
    /// Device id from the nearby list.
    Nearby,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub kind: TargetKind,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareOffer {
    pub transfer_id: String,
    pub ticket: String,
    pub code: Option<String>,
}

/// Lets others send files to this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboxOffer {
    pub code: Option<String>,
    pub ticket: String,
}

/// From where a code of this device can be found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeReach {
    /// Nearby; the internet follows in a moment.
    Publishing,
    LocalNetwork,
    Anywhere,
}

/// Where an entered code is being looked up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeStage {
    LocalNetwork,
    Internet,
}

/// News about a shown code (`reach`) or an entered one (`stage`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeNotice {
    pub code: String,
    pub reach: Option<CodeReach>,
    pub stage: Option<CodeStage>,
}

/// The device that shows a code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeOwner {
    pub device_id: String,
    pub device_name: String,
    /// It waits for files. Otherwise it offers some.
    pub wants_files: bool,
    /// Found over the internet, not on the local network.
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    pub id: String,
    pub name: String,
}

/// What a Wi-Fi radio agreed on with the router.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WifiView {
    pub frequency_mhz: Option<u32>,
    pub megabits: Option<u32>,
}

/// One of the networks that carry a transfer.
#[derive(Debug, Clone, PartialEq)]
pub struct NetworkView {
    /// `Wi-Fi`, `USB`, `USB Direct`, `Ethernet`, `Mobile data`, `Second
    /// internet` or `Internet`.
    pub name: String,
    pub bytes_per_sec: i64,
}

/// One transfer with its latest measurements.
#[derive(Debug, Clone, PartialEq)]
pub struct TransferView {
    pub id: String,
    pub sending: bool,
    pub phase: Phase,
    pub error: Option<String>,
    /// A failed transfer can continue where it stopped.
    pub can_retry: bool,
    pub peer_id: Option<String>,
    pub peer_name: Option<String>,
    pub route: Option<RouteKind>,
    /// For example `LAN Kernel TCP · 4 lanes`.
    pub path: String,
    /// What carries it right now, the main network first. Once it has ended, all
    /// that carried it.
    pub networks: Vec<NetworkView>,
    /// One device is on the Wi-Fi of the other, without a router between them.
    pub direct_wifi: bool,
    pub from_clipboard: bool,
    pub file_count: u32,
    /// The first ten names.
    pub preview: Vec<String>,
    pub saved_paths: Vec<String>,
    pub total_bytes: i64,
    pub verified_bytes: i64,
    pub bytes_per_sec: i64,
    pub average_bytes_per_sec: i64,
    pub eta_ms: Option<i64>,
    pub rtt_ms: Option<f64>,
    pub lanes: u32,
    pub verify_ms: f64,
    /// Measures the connection without reading or writing any file.
    pub speed_test: bool,
    /// The sender's disk, in Mbit/s like the next two. Zero when not measured.
    pub disk_read_mbps: f64,
    pub wire_mbps: f64,
    /// The receiver's disk.
    pub disk_write_mbps: f64,
    /// Time spent flushing files to the device, in the last second.
    pub fsync_ms: u32,
    /// Share of time that incoming data waited for a free buffer.
    pub pool_wait_pct: u32,
    pub congestion_events: i64,
    /// Share of the data that the network lost, where it is known.
    pub loss_pct: Option<f64>,
    pub retransmitted_blocks: u32,
    /// Both devices share a network, but a firewall blocks the direct way.
    pub lan_blocked: bool,
    /// What limits the speed right now, in plain words. May be empty.
    pub bottleneck_hint: String,
    pub sas_code: Option<String>,
    pub awaiting_sas: bool,
    pub awaiting_accept: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileView {
    pub path: String,
    pub size: i64,
}

/// The connection of a transfer moved to another kind of route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteChange {
    pub transfer_id: String,
    pub previous: RouteKind,
    pub current: RouteKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryView {
    pub in_use_bytes: i64,
    pub peak_bytes: i64,
    pub capacity_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterView {
    pub name: String,
    pub address: String,
    pub class_: AdapterClass,
    pub usable: bool,
}

/// Speed of writing to the save folder, in MB/s.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DiskSpeed {
    pub usual: f64,
    /// Below the slow layer of Android's shared storage, where that works.
    pub direct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DoctorView {
    pub version: String,
    pub device_name: String,
    pub device_id: String,
    pub adapters: Vec<AdapterView>,
    pub lan_port: Option<u16>,
    pub nearby_devices: u32,
    pub internet_enabled: bool,
    pub relay_url: Option<String>,
    pub relay_region: Option<String>,
    pub relay_connected: bool,
    pub relay_rtt_ms: Option<f64>,
    pub nat: NatKind,
    pub public_ipv4: Option<String>,
    pub public_ipv6: Option<String>,
    pub download_dir: String,
    pub free_bytes: Option<i64>,
    pub sparse_files: Option<bool>,
    pub problems: Vec<String>,
}

/// Sizes stay far below the limit of a signed number.
fn signed(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

impl From<&core::TransferState> for Phase {
    fn from(state: &core::TransferState) -> Self {
        use core::TransferState as S;
        match state {
            S::Idle => Self::Idle,
            S::Pairing => Self::Pairing,
            S::Connecting => Self::Connecting,
            S::Ready => Self::Ready,
            S::Offering => Self::Offering,
            S::Transferring => Self::Transferring,
            S::Paused => Self::Paused,
            S::Reconnecting => Self::Reconnecting,
            S::Verifying => Self::Verifying,
            S::Completed => Self::Completed,
            S::Cancelled => Self::Cancelled,
            S::Failed(_) => Self::Failed,
        }
    }
}

impl From<core::TransportKind> for RouteKind {
    fn from(kind: core::TransportKind) -> Self {
        match kind {
            core::TransportKind::LanTcp => Self::LanTcp,
            core::TransportKind::QuicDirect => Self::QuicDirect,
            core::TransportKind::QuicRelay => Self::QuicRelay,
        }
    }
}

impl From<core::CodeReach> for CodeReach {
    fn from(reach: core::CodeReach) -> Self {
        match reach {
            core::CodeReach::Publishing => Self::Publishing,
            core::CodeReach::LocalNetwork => Self::LocalNetwork,
            core::CodeReach::Anywhere => Self::Anywhere,
        }
    }
}

impl From<core::CodeSearchStage> for CodeStage {
    fn from(stage: core::CodeSearchStage) -> Self {
        match stage {
            core::CodeSearchStage::LocalNetwork => Self::LocalNetwork,
            core::CodeSearchStage::Internet => Self::Internet,
        }
    }
}

impl From<core::FoundCode> for CodeOwner {
    fn from(found: core::FoundCode) -> Self {
        Self {
            device_id: found.device_id,
            device_name: found.device_name,
            wants_files: found.kind == core::CodeKind::Inbox,
            online: found.online,
        }
    }
}

impl From<Mode> for core::TransportMode {
    fn from(mode: Mode) -> Self {
        match mode {
            Mode::Auto => Self::Auto,
            Mode::Lan => Self::LanTcpOnly,
            Mode::Anywhere => Self::QuicOnly,
        }
    }
}

impl From<Payload> for core::PayloadSource {
    fn from(payload: Payload) -> Self {
        match payload.path {
            Some(path) => Self::Path(path.into()),
            None => Self::Memory {
                name: payload.name,
                data: payload.data.into(),
            },
        }
    }
}

impl From<Target> for core::PeerTarget {
    fn from(target: Target) -> Self {
        match target.kind {
            TargetKind::Ticket => Self::Ticket(target.value),
            TargetKind::Code => Self::Code(target.value),
            TargetKind::Nearby => Self::Nearby(target.value),
        }
    }
}

impl From<core::NearbyDevice> for Device {
    fn from(device: core::NearbyDevice) -> Self {
        Self {
            id: device.device_id,
            name: device.name,
        }
    }
}

impl TransferView {
    pub(crate) fn new(
        snapshot: core::TransferSnapshot,
        live: Option<&core::TelemetryEvent>,
    ) -> Self {
        let error = match &snapshot.state {
            core::TransferState::Failed(error) => Some(error),
            _ => None,
        };
        // Speeds belong to the moment they were measured in.
        let moving = snapshot.state == core::TransferState::Transferring;
        let current = live.filter(|_| moving);
        let live_paths = live
            .map(|live| &live.paths)
            .filter(|paths| !paths.is_empty());
        let networks = match live_paths {
            Some(paths) => paths
                .iter()
                .map(|path| NetworkView {
                    name: path.network.clone(),
                    bytes_per_sec: if moving {
                        signed(path.bytes_per_sec)
                    } else {
                        0
                    },
                })
                .collect(),
            None => snapshot
                .networks
                .into_iter()
                .map(|name| NetworkView {
                    name,
                    bytes_per_sec: 0,
                })
                .collect(),
        };
        Self {
            networks,
            direct_wifi: live.is_some_and(|live| live.direct_wifi),
            phase: Phase::from(&snapshot.state),
            can_retry: error.is_some_and(core::TransferError::is_retryable),
            error: error.map(ToString::to_string),
            sending: snapshot.direction == core::Direction::Send,
            id: snapshot.transfer_id,
            peer_id: snapshot.peer_id,
            peer_name: snapshot.peer_name,
            route: snapshot.transport.map(RouteKind::from),
            path: live
                .map(|live| live.active_path.clone())
                .unwrap_or_default(),
            from_clipboard: snapshot.content == core::ContentKind::Clipboard,
            file_count: snapshot.file_count,
            preview: snapshot.preview,
            saved_paths: snapshot.saved_paths,
            total_bytes: signed(snapshot.total_bytes),
            verified_bytes: signed(snapshot.verified_bytes),
            bytes_per_sec: current.map_or(0, |live| signed(live.bytes_per_sec)),
            average_bytes_per_sec: live.map_or(0, |live| signed(live.average_bytes_per_sec)),
            eta_ms: current.and_then(|live| live.eta_ms).map(signed),
            rtt_ms: live.and_then(|live| live.rtt_ms),
            lanes: live.map_or(0, |live| live.lanes),
            verify_ms: snapshot.verify_ms,
            speed_test: snapshot.content == core::ContentKind::SpeedTest,
            disk_read_mbps: live.map_or(0.0, |live| live.disk_read_mbps),
            wire_mbps: live.map_or(0.0, |live| live.wire_send_mbps.max(live.wire_recv_mbps)),
            disk_write_mbps: live.map_or(0.0, |live| live.disk_write_mbps),
            fsync_ms: live.map_or(0, |live| live.fsync_ms),
            pool_wait_pct: live.map_or(0, |live| live.slab_pool_wait_pct.into()),
            congestion_events: live.map_or(0, |live| signed(live.congestion_events)),
            loss_pct: current.and_then(|live| live.loss_pct),
            retransmitted_blocks: live.map_or(0, |live| live.retransmitted_blocks),
            lan_blocked: live.is_some_and(|live| live.lan_blocked),
            bottleneck_hint: live
                .map(|live| live.bottleneck_hint.clone())
                .unwrap_or_default(),
            sas_code: snapshot.sas_code,
            awaiting_sas: snapshot.awaiting_sas,
            awaiting_accept: snapshot.awaiting_accept,
        }
    }
}

impl From<core::SlabPoolStats> for MemoryView {
    fn from(stats: core::SlabPoolStats) -> Self {
        Self {
            in_use_bytes: signed(stats.in_use_bytes),
            peak_bytes: signed(stats.peak_bytes),
            capacity_bytes: signed(stats.capacity_bytes),
        }
    }
}

impl From<core::TransferFile> for FileView {
    fn from(file: core::TransferFile) -> Self {
        Self {
            path: file.path,
            size: signed(file.size),
        }
    }
}

impl From<core::AdapterReport> for AdapterView {
    fn from(adapter: core::AdapterReport) -> Self {
        use core::AdapterKind as K;
        Self {
            name: adapter.name,
            address: adapter.address,
            class_: match adapter.kind {
                K::Physical => AdapterClass::Physical,
                K::Loopback => AdapterClass::Loopback,
                K::LinkLocal => AdapterClass::LinkLocal,
                K::Virtual => AdapterClass::Virtual,
                K::Vpn => AdapterClass::Vpn,
                K::Cellular => AdapterClass::Cellular,
            },
            usable: adapter.usable,
        }
    }
}

impl From<core::DoctorReport> for DoctorView {
    fn from(report: core::DoctorReport) -> Self {
        use core::NatMapping as N;
        Self {
            version: report.version,
            device_name: report.device_name,
            device_id: report.device_id,
            adapters: report.adapters.into_iter().map(Into::into).collect(),
            lan_port: report.lan_port,
            nearby_devices: report.nearby_devices,
            internet_enabled: report.internet_enabled,
            relay_url: report.relay_url,
            relay_region: report.relay_region,
            relay_connected: report.relay_connected,
            relay_rtt_ms: report.relay_rtt_ms,
            nat: match report.nat {
                N::Unknown => NatKind::Unknown,
                N::Open => NatKind::Open,
                N::Consistent => NatKind::Consistent,
                N::PerPeer => NatKind::PerPeer,
                N::UdpBlocked => NatKind::UdpBlocked,
            },
            public_ipv4: report.public_ipv4,
            public_ipv6: report.public_ipv6,
            download_dir: report.download_dir,
            free_bytes: report.free_bytes.map(signed),
            sparse_files: report.sparse_files,
            problems: report.problems,
        }
    }
}
