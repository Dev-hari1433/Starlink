use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};

use starlink_transport::TransportKind;

use crate::{Direction, TransferState, node::Inner};

/// Interval between telemetry events.
pub(crate) const TELEMETRY_INTERVAL: Duration = Duration::from_millis(200);
const WINDOW: Duration = Duration::from_secs(1);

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

/// Bytes moved within the last second.
#[derive(Default)]
struct SlidingRate {
    samples: VecDeque<(Instant, u64)>,
}

impl SlidingRate {
    fn update(&mut self, now: Instant, total: u64) -> u64 {
        self.samples.push_back((now, total));
        // Keep one sample at or beyond the window edge as the baseline.
        while self
            .samples
            .get(1)
            .is_some_and(|(at, _)| now.duration_since(*at) >= WINDOW)
        {
            self.samples.pop_front();
        }
        match self.samples.front() {
            Some((at, bytes)) if now > *at => {
                let elapsed = now.duration_since(*at).as_secs_f64();
                (total.saturating_sub(*bytes) as f64 / elapsed) as u64
            }
            _ => 0,
        }
    }
}

/// Publishes telemetry until the node shuts down.
pub(crate) async fn run(node: Arc<Inner>) {
    let mut rates: HashMap<String, SlidingRate> = HashMap::new();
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
            if ended && rates.remove(&transfer.id).is_none() {
                continue;
            }
            let moved = transfer.moved_bytes();
            let rate = if ended {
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
                eta_ms: (rate > 0).then(|| (remaining as f64 * 1000.0 / rate as f64) as u64),
                transport: snapshot.transport,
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
