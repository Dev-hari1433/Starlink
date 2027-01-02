use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use starlink_discovery::nic::{describe, is_gateway, is_private_address};
use starlink_protocol::control::Gauges;
use starlink_transport::{RelayPolicy, TransportKind};

use crate::{
    Direction, NodeEvent, RuntimeProfile, TransferState,
    bonding::PathId,
    node::Inner,
    profiler::{Profile, Profiler, Signals, hint},
    transfer::Transfer,
};

/// Interval between telemetry events.
pub(crate) const TELEMETRY_INTERVAL: Duration = Duration::from_millis(250);
/// Names of networks that addresses do not tell.
pub(crate) const MOBILE_DATA: &str = "Mobile data";
pub(crate) const SECOND_INTERNET: &str = "Second internet";
pub(crate) const USB_CABLE: &str = "USB Direct";
/// Shortest span that a speed is measured over.
pub(crate) const WINDOW: Duration = Duration::from_secs(1);
/// Silence this many times longer than usual means that nothing moves.
const STALLED_AFTER: u32 = 3;

/// Live measurements of one transfer, sent every 250 ms while it is active and
/// once more when it ends.
#[derive(Debug, Clone, PartialEq)]
pub struct TelemetryEvent {
    pub transfer_id: String,
    pub direction: Direction,
    pub state: TransferState,
    pub total_bytes: u64,
    /// Verified on the receiving device.
    pub verified_bytes: u64,
    /// Bytes per second over the last second. Senders count what the socket
    /// accepted, receivers what was verified and written.
    pub bytes_per_sec: u64,
    /// Average since the first byte of this session, without pauses.
    pub average_bytes_per_sec: u64,
    pub eta_ms: Option<u64>,
    pub transport: Option<TransportKind>,
    /// The route in words, such as `LAN Kernel TCP · 4 lanes`, or
    /// `Bonded: Wi-Fi (240 Mbps) + USB (1.8 Gbps)`.
    pub active_path: String,
    /// Every network in use right now, the main one first.
    pub paths: Vec<PathTelemetry>,
    /// One device is on the Wi-Fi of the other, without a router between them.
    pub direct_wifi: bool,
    pub remote_address: Option<String>,
    pub lanes: u32,
    pub rtt_ms: Option<f64>,
    pub total_blocks: u32,
    pub verified_blocks: u32,
    pub finalize_ms: f64,
    pub pool_in_use_bytes: u64,
    pub pool_peak_bytes: u64,
    pub pool_capacity_bytes: u64,
    /// Speed of the sender's disk while it was read, in Mbit/s like all the
    /// following. Zero until the sender has reported it.
    pub disk_read_mbps: f64,
    /// What this device put on, or took from, the network. Less than the
    /// payload when files were compressed on the way.
    pub wire_send_mbps: f64,
    pub wire_recv_mbps: f64,
    /// Speed of the receiver's disk while it was written.
    pub disk_write_mbps: f64,
    /// Time the receiver spent flushing files to its device, in the last second.
    pub fsync_ms: u32,
    /// Share of time that incoming data waited for a free buffer.
    pub slab_pool_wait_pct: u8,
    /// Times that QUIC slowed down because of losses.
    pub congestion_events: u64,
    /// Share of the data that the network lost, in percent. Only the sender of
    /// a transfer over TCP knows it.
    pub loss_pct: Option<f64>,
    /// Blocks sent again because they arrived damaged.
    pub retransmitted_blocks: u32,
    /// The devices share a network, but a firewall keeps them from using it.
    pub lan_blocked: bool,
    /// What limits the speed right now, in plain words.
    pub bottleneck_hint: String,
}

/// One of the networks that carry a transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathTelemetry {
    /// `Wi-Fi`, `USB`, `Ethernet` or `Internet`.
    pub network: String,
    pub transport: TransportKind,
    pub remote: String,
    pub bytes_per_sec: u64,
}

/// Measures every network of one transfer.
#[derive(Default)]
struct PathMeters {
    names: HashMap<IpAddr, &'static str>,
    routers: HashMap<IpAddr, bool>,
    rates: HashMap<PathId, SlidingRate>,
}

impl PathMeters {
    /// Asks the system only once for each address.
    fn is_direct_wifi(&mut self, paths: &[PathTelemetry]) -> bool {
        paths
            .iter()
            .filter(|path| path.network == "Wi-Fi" && path.transport != TransportKind::QuicRelay)
            .filter_map(|path| path.remote.parse::<SocketAddr>().ok())
            .any(|remote| {
                let ip = remote.ip();
                *self.routers.entry(ip).or_insert_with(|| is_gateway(ip))
            })
    }

    fn update(&mut self, now: Instant, transfer: &Transfer) -> Vec<PathTelemetry> {
        let paths = transfer.paths();
        self.rates
            .retain(|id, _| paths.iter().any(|path| path.id == *id));
        let Some(main) = paths.first().map(|path| path.info.kind) else {
            return Vec::new();
        };
        // QUIC next to TCP is no network of its own.
        let has_mobile = paths
            .iter()
            .any(|path| path.network == Some(MOBILE_DATA) && path.info.local.is_none());
        let networks = paths
            .into_iter()
            .filter(|path| main != TransportKind::LanTcp || path.info.kind == main);
        networks
            .map(|path| {
                // QUIC does not say which adapter it uses, but a neighbor does.
                let remote = path.info.remote.parse().ok();
                let nearby = remote
                    .map(|addr: SocketAddr| addr.ip().to_canonical())
                    .filter(is_private_address);
                let ip = path.info.local.map(|local| local.ip()).or(nearby);
                let network = match (path.network, ip) {
                    (Some(name), _) => name,
                    (None, Some(ip)) => *self.names.entry(ip).or_insert_with(|| describe(ip)),
                    (None, None) if has_mobile => "Wi-Fi",
                    (None, None) => "Internet",
                };
                if path.moved > 0 {
                    transfer.note_network(network);
                }
                let rate = self.rates.entry(path.id).or_default();
                PathTelemetry {
                    network: network.to_owned(),
                    transport: path.info.kind,
                    remote: path.info.remote,
                    bytes_per_sec: rate.update(now, path.moved),
                }
            })
            .collect()
    }
}

/// Such as `240 Mbps` or `1.8 Gbps`.
fn speed(bytes_per_sec: u64) -> String {
    let megabits = bytes_per_sec as f64 * 8.0 / 1e6;
    if megabits < 999.5 {
        format!("{megabits:.0} Mbps")
    } else {
        format!("{:.1} Gbps", megabits / 1e3)
    }
}

fn describe_bond(paths: &[PathTelemetry]) -> String {
    let parts: Vec<String> = paths
        .iter()
        .map(|path| format!("{} ({})", path.network, speed(path.bytes_per_sec)))
        .collect();
    format!("Bonded: {}", parts.join(" + "))
}

/// Human name of the region in a relay URL; the host itself if it is not known.
pub(crate) fn relay_region(url: &str) -> String {
    let host = url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split(['/', ':'])
        .next()
        .unwrap_or(url)
        .trim_end_matches('.');
    let region = match host.split(['-', '.']).next().unwrap_or(host) {
        "in" | "india" | "mumbai" => "India",
        "use1" => "US East",
        "usw1" => "US West",
        "euc1" | "euw1" => "Europe",
        "aps1" => "Asia Pacific",
        _ => host,
    };
    region.to_owned()
}

/// Whether `remote` is an address inside a local network.
fn is_private(remote: &str) -> bool {
    remote
        .parse::<SocketAddr>()
        .is_ok_and(|addr| is_private_address(&addr.ip().to_canonical()))
}

/// Describes the active route for people.
pub(crate) fn describe_path(
    kind: Option<TransportKind>,
    remote: Option<&str>,
    lanes: u32,
    assist_lanes: u32,
) -> String {
    let Some(kind) = kind else {
        return "Connecting".to_owned();
    };
    let remote = remote.unwrap_or_default();
    match kind {
        // QUIC took over on a network that loses too much for TCP.
        TransportKind::LanTcp if lanes == 0 && assist_lanes > 0 => {
            TransportKind::QuicDirect.to_string()
        }
        TransportKind::LanTcp if lanes > 0 => {
            let plural = if lanes == 1 { "" } else { "s" };
            let assist = match assist_lanes {
                0 => String::new(),
                lanes => format!(" + {lanes} QUIC"),
            };
            format!("{kind} · {lanes} lane{plural}{assist}")
        }
        TransportKind::QuicRelay if remote.contains("://") => {
            format!("QUIC Relay ({})", relay_region(remote))
        }
        TransportKind::LanTcp | TransportKind::QuicDirect | TransportKind::QuicRelay => {
            kind.to_string()
        }
    }
}

/// Speed over the last second, or over the last two arrivals when these are
/// further apart: on a slow connection a whole block takes many seconds.
#[derive(Default)]
struct SlidingRate {
    /// The moments at which the total had changed.
    samples: VecDeque<(Instant, u64)>,
}

impl SlidingRate {
    fn update(&mut self, now: Instant, total: u64) -> u64 {
        if self.samples.back().is_none_or(|(_, bytes)| *bytes != total) {
            self.samples.push_back((now, total));
        }
        // Keep one sample at or beyond the window edge as the baseline.
        while self.samples.len() > 2
            && self
                .samples
                .get(1)
                .is_some_and(|(at, _)| now.duration_since(*at) >= WINDOW)
        {
            self.samples.pop_front();
        }
        let (Some((from, bytes)), Some((last, _))) = (self.samples.front(), self.samples.back())
        else {
            return 0;
        };
        let times = self.samples.iter().map(|(at, _)| *at);
        let gaps = times.clone().skip(1).zip(times);
        let usual = gaps.map(|(next, at)| next - at).max().unwrap_or_default();
        if self.samples.len() > 1 && now.duration_since(*last) >= WINDOW.max(usual * STALLED_AFTER)
        {
            self.samples = VecDeque::from([(now, total)]);
            return 0;
        }
        if now <= *from {
            return 0;
        }
        let elapsed = now.duration_since(*from).as_secs_f64();
        (total.saturating_sub(*bytes) as f64 / elapsed) as u64
    }
}

/// Publishes telemetry until the node shuts down.
pub(crate) async fn run(node: Arc<Inner>) {
    let mut rates: HashMap<String, SlidingRate> = HashMap::new();
    let mut profilers: HashMap<String, Profiler> = HashMap::new();
    let mut meters: HashMap<String, PathMeters> = HashMap::new();
    let mut reported: HashSet<String> = HashSet::new();
    let mut kinds: HashMap<String, TransportKind> = HashMap::new();
    let mut ticks = tokio::time::interval(TELEMETRY_INTERVAL);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            () = node.shutdown.cancelled() => return,
            _ = ticks.tick() => {}
        }
        let now = Instant::now();
        for transfer in node.all_transfers() {
            let snapshot = transfer.snapshot();
            let ended = snapshot.state.is_terminal();
            if ended {
                // Also for a transfer too quick to be seen while it ran.
                if !reported.insert(transfer.id.clone()) {
                    continue;
                }
                rates.remove(&transfer.id);
                profilers.remove(&transfer.id);
                meters.remove(&transfer.id);
                kinds.remove(&transfer.id);
            } else if transfer.active_lanes() > 0
                && let Some(current) = snapshot.transport
                && let Some(previous) = kinds.insert(transfer.id.clone(), current)
                && previous != current
            {
                transfer.emit(NodeEvent::PathChanged {
                    transfer_id: transfer.id.clone(),
                    previous,
                    current,
                });
            }
            let moved = transfer.moved_bytes();
            let rate = if ended {
                0
            } else if snapshot.state != TransferState::Transferring {
                // Starts afresh, so that a pause does not count as slowness.
                rates.insert(transfer.id.clone(), SlidingRate::default());
                0
            } else {
                rates
                    .entry(transfer.id.clone())
                    .or_default()
                    .update(now, moved)
            };
            let profile = if snapshot.state == TransferState::Transferring {
                let profiler = profilers.entry(transfer.id.clone()).or_default();
                profiler.update(now, &transfer)
            } else {
                profilers.remove(&transfer.id);
                Profile::default()
            };
            let gauges = Gauges {
                disk_mbps: profile.disk_mbps as u32,
                disk_busy_pct: profile.disk_busy_pct,
                pool_wait_pct: profile.pool_wait_pct,
                fsync_ms: profile.fsync_ms,
                is_phone: node.config.profile == RuntimeProfile::Mobile,
            };
            transfer.set_gauges(gauges);
            let sending = snapshot.direction == Direction::Send;
            let peer = transfer.peer_gauges().unwrap_or_default();
            let (sender, receiver) = if sending {
                (gauges, peer)
            } else {
                (peer, gauges)
            };
            let wire = |ours: bool| if ours { profile.wire_mbps } else { 0.0 };
            let remaining = snapshot.total_bytes.saturating_sub(snapshot.verified_bytes);
            let average = if snapshot.transfer_ms > 0.0 {
                (moved as f64 * 1000.0 / snapshot.transfer_ms) as u64
            } else {
                0
            };
            let route = transfer.route_info();
            let rtt_ms = route.as_ref().and_then(|route| route.rtt_ms);
            let lan_blocked = transfer.lan_blocked();
            let bottleneck_hint = if snapshot.state == TransferState::Transferring {
                hint(&Signals {
                    direction: Some(snapshot.direction),
                    transport: snapshot.transport,
                    nearby: snapshot.transport == Some(TransportKind::LanTcp)
                        || route
                            .as_ref()
                            .is_some_and(|route| is_private(&route.remote)),
                    lan_blocked,
                    speed_test: snapshot.speed_test,
                    public_relay: node.config.relays == RelayPolicy::Public,
                    rtt_ms,
                    local: profile,
                    gauges,
                    peer_gauges: transfer.peer_gauges(),
                })
            } else {
                String::new()
            };
            let (paths, direct_wifi) = if ended {
                (Vec::new(), false)
            } else {
                let meters = meters.entry(transfer.id.clone()).or_default();
                let paths = meters.update(now, &transfer);
                let direct = meters.is_direct_wifi(&paths);
                (paths, direct)
            };
            let active_path = if paths.len() > 1 {
                describe_bond(&paths)
            } else {
                describe_path(
                    snapshot.transport,
                    route.as_ref().map(|route| route.remote.as_str()),
                    transfer.active_lanes(),
                    transfer.assist_lanes(),
                )
            };
            let pool = node.pool.stats();
            let event = TelemetryEvent {
                transfer_id: snapshot.transfer_id,
                direction: snapshot.direction,
                state: snapshot.state,
                total_bytes: snapshot.total_bytes,
                verified_bytes: snapshot.verified_bytes,
                bytes_per_sec: rate,
                average_bytes_per_sec: average,
                eta_ms: (rate > 0).then_some((remaining as f64 * 1000.0 / rate as f64) as u64),
                transport: snapshot.transport,
                active_path,
                paths,
                direct_wifi,
                remote_address: route.as_ref().map(|route| route.remote.clone()),
                lanes: transfer.active_lanes(),
                rtt_ms,
                total_blocks: snapshot.total_blocks,
                verified_blocks: snapshot.verified_blocks,
                finalize_ms: snapshot.finalize_ms,
                pool_in_use_bytes: pool.in_use_bytes,
                pool_peak_bytes: pool.peak_bytes,
                pool_capacity_bytes: pool.capacity_bytes,
                disk_read_mbps: f64::from(sender.disk_mbps),
                wire_send_mbps: wire(sending),
                wire_recv_mbps: wire(!sending),
                disk_write_mbps: f64::from(receiver.disk_mbps),
                fsync_ms: receiver.fsync_ms,
                slab_pool_wait_pct: receiver.pool_wait_pct,
                congestion_events: transfer
                    .losses()
                    .map_or(0, |losses| losses.congestion_events),
                loss_pct: (sending
                    && profile.settled
                    && snapshot.transport == Some(TransportKind::LanTcp)
                    && transfer.active_lanes() > 0)
                    .then_some(profile.tcp_loss_pct),
                retransmitted_blocks: snapshot.resent_blocks,
                lan_blocked,
                bottleneck_hint,
            };
            tracing::trace!(
                path = %event.active_path,
                mbit = event.bytes_per_sec * 8 / 1_000_000,
                rtt_ms = ?event.rtt_ms,
                congestion = event.congestion_events,
                starved = profile.starved_pct,
                pool_wait = event.slab_pool_wait_pct,
                disk_busy = receiver.disk_busy_pct,
                fsync_ms = event.fsync_ms,
                "{}", event.bottleneck_hint
            );
            // Nobody listening is not an error.
            let _ = node.telemetry.send(event);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_blocks_still_have_a_speed() {
        let (start, mut rate) = (Instant::now(), SlidingRate::default());
        let mut at = |secs: u64, total| rate.update(start + Duration::from_secs(secs), total);
        assert_eq!(at(0, 0), 0);
        // One block of 4,000 bytes every 10 seconds.
        for second in 1..10 {
            at(second, 0);
        }
        assert_eq!(at(10, 4000), 400);
        assert_eq!(at(15, 4000), 400 * 10 / 15);
        // Nothing for a long time: it has stopped.
        for second in 16..60 {
            at(second, 4000);
        }
        assert_eq!(at(60, 4000), 0);
        // A fast one is measured over the last second only.
        at(61, 14_000);
        assert_eq!(at(62, 34_000), 20_000);
    }

    #[test]
    fn paths_are_described_for_people() {
        use TransportKind as K;
        let text = |kind, remote| describe_path(Some(kind), Some(remote), 4, 0);
        assert_eq!(text(K::LanTcp, "10.0.0.2:1"), "LAN Kernel TCP · 4 lanes");
        assert_eq!(text(K::QuicDirect, "1.2.3.4:5"), "QUIC Direct P2P");
        assert_eq!(
            describe_path(Some(K::LanTcp), Some("10.0.0.2:1"), 2, 4),
            "LAN Kernel TCP · 2 lanes + 4 QUIC"
        );
        assert_eq!(
            text(K::QuicRelay, "https://aps1-1.relay.n0.iroh.link./"),
            "QUIC Relay (Asia Pacific)"
        );
        assert_eq!(
            text(K::QuicRelay, "https://relay.example.in/"),
            "QUIC Relay (relay.example.in)"
        );
        assert_eq!(describe_path(None, None, 0, 0), "Connecting");
    }

    #[test]
    fn several_networks_are_named_with_their_speeds() {
        let path = |network: &str, megabits: u64| PathTelemetry {
            network: network.to_owned(),
            transport: TransportKind::LanTcp,
            remote: String::new(),
            bytes_per_sec: megabits * 125_000,
        };
        assert_eq!(
            describe_bond(&[path("Wi-Fi", 240), path("USB", 1800)]),
            "Bonded: Wi-Fi (240 Mbps) + USB (1.8 Gbps)"
        );
    }

    #[test]
    fn rate_covers_the_last_second_only() {
        let start = Instant::now();
        let mut rate = SlidingRate::default();
        assert_eq!(rate.update(start, 0), 0);
        for step in 1..=10u32 {
            let now = start + TELEMETRY_INTERVAL * step;
            let value = rate.update(now, u64::from(step) * 250);
            assert!((990..=1010).contains(&value), "{value}");
        }
        let mut value = 0;
        for step in 11..=16u32 {
            value = rate.update(start + TELEMETRY_INTERVAL * step, 2500);
        }
        assert_eq!(value, 0, "a stalled transfer reports zero");
    }
}
