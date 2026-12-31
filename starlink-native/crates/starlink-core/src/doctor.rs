use starlink_discovery::nic::{self, AdapterKind};
use starlink_storage::platform;
use starlink_transport::{NatMapping, QuicDiagnosis};

use crate::{node::Inner, telemetry::relay_region};

/// One address of one network adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterReport {
    pub name: String,
    pub address: String,
    pub kind: AdapterKind,
    /// Announced to nearby devices.
    pub usable: bool,
}

/// Snapshot of everything that decides how well transfers will work here.
#[derive(Debug, Clone, PartialEq)]
pub struct DoctorReport {
    pub version: String,
    pub device_name: String,
    pub device_id: String,
    pub adapters: Vec<AdapterReport>,
    pub lan_port: Option<u16>,
    pub nearby_devices: u32,
    pub internet_enabled: bool,
    pub relay_url: Option<String>,
    pub relay_region: Option<String>,
    pub relay_connected: bool,
    pub relay_rtt_ms: Option<f64>,
    pub nat: NatMapping,
    pub public_ipv4: Option<String>,
    pub public_ipv6: Option<String>,
    pub download_dir: String,
    pub free_bytes: Option<u64>,
    /// Large files can be reserved without filling them with zeros first.
    pub sparse_files: Option<bool>,
    /// What to fix, in plain words. Empty when all is well.
    pub problems: Vec<String>,
}

pub(crate) async fn examine(node: &Inner) -> DoctorReport {
    let dir = node.download_dir();
    let dir = std::path::absolute(&dir).unwrap_or(dir);
    let probe_dir = dir.clone();
    let disk = node.io.run(move || {
        let ready = std::fs::create_dir_all(&probe_dir);
        Ok::<_, starlink_storage::StorageError>((
            platform::free_space(&probe_dir).ok(),
            ready.and_then(|()| platform::supports_sparse(&probe_dir)),
        ))
    });
    let (internet, disk) = tokio::join!(node.router.diagnose(), disk);
    let (free_bytes, sparse) = disk.map_or((None, None), |(free, sparse)| (free, Some(sparse)));
    let adapters: Vec<AdapterReport> = nic::adapters()
        .into_iter()
        .map(|adapter| AdapterReport {
            usable: adapter.is_usable(),
            name: adapter.name,
            address: adapter.address.to_string(),
            kind: adapter.kind,
        })
        .collect();

    let mut problems = Vec::new();
    let mut check = |bad: bool, advice: &str| {
        if bad {
            problems.push(advice.to_owned());
        }
    };
    check(
        !adapters.iter().any(|adapter| adapter.usable),
        "No Wi-Fi or Ethernet connection was found.",
    );
    check(
        matches!(sparse, Some(Err(_)) | None),
        "The save folder cannot be written to.",
    );
    check(
        free_bytes.is_some_and(|free| free < 1_000_000_000),
        "Less than 1 GB is free in the save folder.",
    );
    let relays_on = node.config.relays != starlink_transport::RelayPolicy::Disabled;
    if let Some(internet) = &internet {
        check(
            internet.captive_portal,
            "This network wants you to sign in through a web page first.",
        );
        check(
            relays_on && !internet.relay_connected,
            "No relay can be reached, so transfers over the internet may fail.",
        );
        check(
            internet.nat == NatMapping::UdpBlocked && internet.relay_connected,
            "This network blocks UDP, so internet transfers go through a relay.",
        );
        check(
            internet.nat == NatMapping::PerPeer,
            "This router makes direct internet connections difficult; a relay may be used.",
        );
    }
    let quic = internet.unwrap_or(QuicDiagnosis {
        relay_url: None,
        relay_connected: false,
        relay_rtt: None,
        nat: NatMapping::Unknown,
        public_v4: None,
        public_v6: None,
        captive_portal: false,
    });
    DoctorReport {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        device_name: node.config.device_name.clone(),
        device_id: node.identity.id().to_string(),
        adapters,
        lan_port: node.router.lan_port(),
        nearby_devices: node.nearby_count(),
        internet_enabled: relays_on && node.router.quic_port().is_some(),
        relay_region: quic.relay_url.as_deref().map(relay_region),
        relay_url: quic.relay_url,
        relay_connected: quic.relay_connected,
        relay_rtt_ms: quic.relay_rtt.map(|rtt| rtt.as_secs_f64() * 1e3),
        nat: quic.nat,
        public_ipv4: quic.public_v4.map(|addr| addr.ip().to_string()),
        public_ipv6: quic.public_v6.map(|addr| addr.ip().to_string()),
        download_dir: dir.display().to_string(),
        free_bytes,
        sparse_files: sparse.and_then(Result::ok),
        problems,
    }
}
