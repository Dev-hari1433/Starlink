use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use starlink_transport::TransportKind;

use crate::{Direction, NodeEvent, TransferState, node::Inner};

/// Interval between telemetry events.
pub(crate) const TELEMETRY_INTERVAL: Duration = Duration::from_millis(200);
/// Shortest span that a speed is measured over.
const WINDOW: Duration = Duration::from_secs(1);
/// Silence this many times longer than usual means that nothing moves.
const STALLED_AFTER: u32 = 3;

/// Live measurements of one transfer, sent every 200 ms while it is active and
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
    /// The route in words, such as `LAN Kernel TCP (4 lanes)`.
    pub path: String,
    pub remote_address: Option<String>,
    pub lanes: u32,
    pub rtt_ms: Option<f64>,
    pub total_blocks: u32,
    pub verified_blocks: u32,
    pub finalize_ms: f64,
    pub pool_in_use_bytes: u64,
    pub pool_peak_bytes: u64,
    pub pool_capacity_bytes: u64,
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
        "use1" => "US East",
        "usw1" => "US West",
        "euc1" | "euw1" => "Europe",
        "aps1" => "Asia Pacific",
        _ => host,
    };
    region.to_owned()
}

/// Describes the active route for people.
pub(crate) fn describe_path(
    kind: Option<TransportKind>,
    remote: Option<&str>,
    lanes: u32,
) -> String {
    let Some(kind) = kind else {
        return "Connecting".to_owned();
    };
    let remote = remote.unwrap_or_default();
    match kind {
        TransportKind::LanTcp if lanes > 0 => format!("{kind} ({lanes} lanes)"),
        TransportKind::QuicDirect => match remote.parse::<SocketAddr>() {
            Ok(addr) if addr.is_ipv4() => format!("{kind} (IPv4)"),
            Ok(_) => format!("{kind} (IPv6)"),
            Err(_) => kind.to_string(),
        },
        TransportKind::QuicRelay if remote.contains("://") => {
            format!("QUIC Encrypted Relay ({})", relay_region(remote))
        }
        TransportKind::LanTcp | TransportKind::QuicRelay => kind.to_string(),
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
            let remaining = snapshot.total_bytes.saturating_sub(snapshot.verified_bytes);
            let average = if snapshot.transfer_ms > 0.0 {
                (moved as f64 * 1000.0 / snapshot.transfer_ms) as u64
            } else {
                0
            };
            let route = transfer.route_info();
            let pool = node.pool.stats();
            // Nobody listening is not an error.
            let _ = node.telemetry.send(TelemetryEvent {
                transfer_id: snapshot.transfer_id,
                direction: snapshot.direction,
                state: snapshot.state,
                total_bytes: snapshot.total_bytes,
                verified_bytes: snapshot.verified_bytes,
                bytes_per_sec: rate,
                average_bytes_per_sec: average,
                eta_ms: (rate > 0).then_some((remaining as f64 * 1000.0 / rate as f64) as u64),
                transport: snapshot.transport,
                path: describe_path(
                    snapshot.transport,
                    route.as_ref().map(|route| route.remote.as_str()),
                    transfer.active_lanes(),
                ),
                remote_address: route.as_ref().map(|route| route.remote.clone()),
                lanes: transfer.active_lanes(),
                rtt_ms: route.and_then(|route| route.rtt_ms),
                total_blocks: snapshot.total_blocks,
                verified_blocks: snapshot.verified_blocks,
                finalize_ms: snapshot.finalize_ms,
                pool_in_use_bytes: pool.in_use_bytes,
                pool_peak_bytes: pool.peak_bytes,
                pool_capacity_bytes: pool.capacity_bytes,
            });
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
        let text = |kind, remote| describe_path(Some(kind), Some(remote), 4);
        assert_eq!(text(K::LanTcp, "10.0.0.2:1"), "LAN Kernel TCP (4 lanes)");
        assert_eq!(text(K::QuicDirect, "1.2.3.4:5"), "QUIC Direct P2P (IPv4)");
        assert_eq!(
            text(K::QuicDirect, "[2001:db8::1]:5"),
            "QUIC Direct P2P (IPv6)"
        );
        assert_eq!(
            text(K::QuicRelay, "https://aps1-1.relay.n0.iroh.link./"),
            "QUIC Encrypted Relay (Asia Pacific)"
        );
        assert_eq!(
            text(K::QuicRelay, "https://relay.example.in/"),
            "QUIC Encrypted Relay (relay.example.in)"
        );
        assert_eq!(describe_path(None, None, 0), "Connecting");
    }

    #[test]
    fn rate_covers_the_last_second_only() {
        let start = Instant::now();
        let mut rate = SlidingRate::default();
        assert_eq!(rate.update(start, 0), 0);
        for step in 1..=10u32 {
            let now = start + TELEMETRY_INTERVAL * step;
            let value = rate.update(now, u64::from(step) * 200);
            assert!((990..=1010).contains(&value), "{value}");
        }
        let mut value = 0;
        for step in 11..=16u32 {
            value = rate.update(start + TELEMETRY_INTERVAL * step, 2000);
        }
        assert_eq!(value, 0, "a stalled transfer reports zero");
    }
}
