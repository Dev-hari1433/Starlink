//! How fast QUIC may send.
//!
//! BBR, because it keeps its speed when Wi-Fi or a mobile network loses
//! packets that did not overflow any queue. CUBIC, the usual choice, takes
//! every loss for a full queue and crawls on such networks.
//!
//! Four things are added to it here.
//!
//! BBR version 3 slows down a little for every round trip with a loss. On a
//! connection that always loses one packet in a hundred these steps add up to a
//! third of the speed. So single losses are kept from it, and only a loss rate
//! that speaks of full queues is passed on.
//!
//! Its memory for the best speed seen should last for two probes, several
//! seconds apart. In the library it lasts for two round trips, because the
//! filter behind it moves on with every one of them. As BBR sends slightly less
//! than it measures, it then slows down by one or two percent each round trip
//! until the next probe. So the best speed is remembered here as well.
//!
//! Some relays and mobile networks let a first burst through and then slow down
//! a hundredfold. BBR keeps believing in the burst, and sends until queues of a
//! minute build up. So a queue that stays far too long is left to drain, and
//! the speed is then measured afresh.
//!
//! Following every packet as BBR does also costs processor time, which is what
//! limits QUIC inside one device and on very fast wired networks. These are
//! recognized by their round trip. They use CUBIC, which is cheaper, and change
//! to BBR for good as soon as anything gets lost.

use std::{
    any::Any,
    sync::Arc,
    time::{Duration, Instant},
};

use noq_proto::{
    RttEstimator,
    congestion::{Bbr3Config, Controller, ControllerFactory, ControllerMetrics, CubicConfig},
};

/// Round trips below this happen within one device or one wired network.
const INSTANT_RTT: Duration = Duration::from_millis(1);
/// The first round trips include the work of the handshake, so a few more count.
const MEASURED_ACKS: u32 = 500;
/// Up to this share, losses say nothing about queues. Also BBR's own limit.
const NOISE: f64 = 0.02;
/// The loss rate covers one to two of these.
const LOSS_SPAN: Duration = Duration::from_millis(250);
/// The best speed is the one of the last one to two of these. BBR probes for
/// more every two to three seconds.
const SPEED_SPAN: Duration = Duration::from_secs(3);

/// A single best moment is a little too good; this avoids a standing queue.
const MEMORY_MARGIN: f64 = 0.97;

/// A queue of this length, and some round trips, is much too long...
const LONG_QUEUE: Duration = Duration::from_secs(1);
const LONG_QUEUE_RTTS: u32 = 4;
/// ...when it stays for this long. A network that was silent for a moment
/// answers quickly again.
const JAM: Duration = Duration::from_millis(500);
/// Packets that may be under way while a queue drains.
const DRAIN_PACKETS: u64 = 4;

/// Builds an [`Adaptive`] controller for every network path.
#[derive(Debug, Default)]
pub(crate) struct AdaptiveConfig(Arc<Bbr3Config>);

impl ControllerFactory for AdaptiveConfig {
    fn build(self: Arc<Self>, now: Instant, current_mtu: u16) -> Box<dyn Controller> {
        Box::new(Adaptive {
            inner: self.0.clone().build(now, current_mtu),
            bbr: self.0.clone(),
            mtu: current_mtu,
            stage: Stage::Measuring(MEASURED_ACKS),
            losses: LossRate::new(now),
            best: BestSpeed::new(now),
            queue: Queue::Short,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// BBR, while this many acknowledgements may still show that the path is
    /// next to instant.
    Measuring(u32),
    /// CUBIC, on a path that is next to instant and has not lost anything.
    Instant,
    /// BBR, for the rest of the connection.
    Settled,
}

/// How long packets wait on their way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Queue {
    Short,
    /// Too long since this moment.
    Long(Instant),
    /// Next to nothing is sent since this moment, until the queue is gone.
    Draining(Instant),
}

/// Share of data lost in the last moments.
#[derive(Debug, Clone, Copy)]
struct LossRate {
    since: Instant,
    /// Bytes sent and lost: in the span before, and in the current one.
    before: (u64, u64),
    current: (u64, u64),
}

impl LossRate {
    fn new(now: Instant) -> Self {
        Self {
            since: now,
            before: (0, 0),
            current: (0, 0),
        }
    }

    fn advance(&mut self, now: Instant) {
        if now.saturating_duration_since(self.since) >= LOSS_SPAN {
            self.before = std::mem::take(&mut self.current);
            self.since = now;
        }
    }

    /// Whether so much is lost that a queue must be overflowing.
    fn is_high(&self) -> bool {
        let sent = self.before.0 + self.current.0;
        let lost = self.before.1 + self.current.1;
        lost as f64 > sent as f64 * NOISE
    }
}

/// The best bandwidth in the last moments, in bits per second.
#[derive(Debug, Clone, Copy)]
struct BestSpeed {
    since: Instant,
    before: u64,
    current: u64,
}

impl BestSpeed {
    fn new(now: Instant) -> Self {
        Self {
            since: now,
            before: 0,
            current: 0,
        }
    }

    fn update(&mut self, now: Instant, estimate: u64) {
        if now.saturating_duration_since(self.since) >= SPEED_SPAN {
            self.before = std::mem::take(&mut self.current);
            self.since = now;
        }
        self.current = self.current.max(estimate);
    }

    fn get(&self) -> u64 {
        self.before.max(self.current)
    }
}

#[derive(Debug)]
struct Adaptive {
    inner: Box<dyn Controller>,
    bbr: Arc<Bbr3Config>,
    mtu: u16,
    stage: Stage,
    losses: LossRate,
    best: BestSpeed,
    queue: Queue,
}

impl Adaptive {
    /// Learns from a packet that was sent at `sent` and is now confirmed.
    fn watch_queue(&mut self, now: Instant, sent: Instant, shortest: Duration) {
        let waited = now.saturating_duration_since(sent);
        let limit = LONG_QUEUE + shortest * LONG_QUEUE_RTTS;
        self.queue = match self.queue {
            Queue::Draining(since) if sent >= since && waited < limit / 2 => {
                self.inner = self.bbr.clone().build(now, self.mtu);
                self.stage = Stage::Settled;
                self.best = BestSpeed::new(now);
                self.losses = LossRate::new(now);
                Queue::Short
            }
            // What was sent before says nothing about the queue now.
            Queue::Draining(since) => Queue::Draining(since),
            _ if waited < limit => Queue::Short,
            Queue::Short => Queue::Long(now),
            Queue::Long(since) if now.saturating_duration_since(since) >= JAM => {
                tracing::debug!(?waited, ?shortest, "the connection is jammed, draining it");
                Queue::Draining(now)
            }
            Queue::Long(since) => Queue::Long(since),
        };
    }

    fn is_draining(&self) -> bool {
        matches!(self.queue, Queue::Draining(_))
    }
}

impl Controller for Adaptive {
    fn on_sent(&mut self, now: Instant, bytes: u64, largest_pn: u64) {
        self.inner.on_sent(now, bytes, largest_pn);
    }

    fn on_packet_sent(&mut self, now: Instant, bytes: u16, pn: u64) {
        // Next to instant paths are limited by the processor: nothing extra.
        if self.stage != Stage::Instant {
            self.losses.advance(now);
            self.losses.current.0 += u64::from(bytes);
        }
        self.inner.on_packet_sent(now, bytes, pn);
    }

    fn on_cwnd_limited(&mut self) {
        self.inner.on_cwnd_limited();
    }

    fn on_ack(
        &mut self,
        now: Instant,
        sent: Instant,
        bytes: u64,
        pn: u64,
        app_limited: bool,
        rtt: &RttEstimator,
    ) {
        self.watch_queue(now, sent, rtt.min());
        if let Stage::Measuring(left) = self.stage {
            self.stage = if rtt.min() < INSTANT_RTT {
                self.inner = Arc::new(CubicConfig::default()).build(now, self.mtu);
                Stage::Instant
            } else if left == 0 {
                Stage::Settled
            } else {
                Stage::Measuring(left - 1)
            };
        }
        self.inner.on_ack(now, sent, bytes, pn, app_limited, rtt);
    }

    fn on_end_acks(
        &mut self,
        now: Instant,
        in_flight: u64,
        app_limited: bool,
        largest_packet_num_acked: Option<u64>,
    ) {
        self.inner
            .on_end_acks(now, in_flight, app_limited, largest_packet_num_acked);
        if self.stage != Stage::Instant
            && let Some(estimate) = self.inner.metrics().bandwidth_estimate
        {
            self.best.update(now, estimate);
        }
    }

    fn on_congestion_event(
        &mut self,
        now: Instant,
        sent: Instant,
        is_persistent_congestion: bool,
        is_ecn: bool,
        lost_bytes: u64,
        largest_lost_pn: u64,
    ) {
        if std::mem::replace(&mut self.stage, Stage::Settled) == Stage::Instant {
            self.inner = self.bbr.clone().build(now, self.mtu);
            return;
        }
        self.inner.on_congestion_event(
            now,
            sent,
            is_persistent_congestion,
            is_ecn,
            lost_bytes,
            largest_lost_pn,
        );
    }

    fn on_packet_lost(&mut self, lost_bytes: u16, pn: u64, now: Instant) {
        self.losses.advance(now);
        self.losses.current.1 += u64::from(lost_bytes);
        if self.losses.is_high() {
            // The network has become slower, so the past does not count.
            self.best = BestSpeed::new(now);
            self.inner.on_packet_lost(lost_bytes, pn, now);
        }
    }

    fn on_spurious_congestion_event(&mut self) {
        self.inner.on_spurious_congestion_event();
    }

    fn on_mtu_update(&mut self, new_mtu: u16) {
        self.mtu = new_mtu;
        self.inner.on_mtu_update(new_mtu);
    }

    fn on_ack_frequency_update(
        &mut self,
        ack_eliciting_threshold: u64,
        requested_max_ack_delay: Duration,
    ) {
        self.inner
            .on_ack_frequency_update(ack_eliciting_threshold, requested_max_ack_delay);
    }

    fn window(&self) -> u64 {
        if self.is_draining() {
            return DRAIN_PACKETS * u64::from(self.mtu);
        }
        self.inner.window()
    }

    fn metrics(&self) -> ControllerMetrics {
        let mut metrics = self.inner.metrics();
        // The window stays as it is: twice what fits into a round trip, which
        // bounds the queue should the network have become slower.
        if let (Some(rate), Some(estimate)) = (metrics.pacing_rate, metrics.bandwidth_estimate) {
            let gain = self.best.get().max(estimate) as f64 / estimate.max(1) as f64;
            metrics.pacing_rate = Some((rate as f64 * (gain * MEMORY_MARGIN).max(1.0)) as u64);
        }
        metrics
    }

    fn clone_box(&self) -> Box<dyn Controller> {
        Box::new(Self {
            inner: self.inner.clone_box(),
            bbr: self.bbr.clone(),
            ..*self
        })
    }

    fn initial_window(&self) -> u64 {
        self.inner.initial_window()
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any> {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lose_one(controller: &mut dyn Controller, now: Instant) {
        controller.on_congestion_event(now, now, false, false, 1200, 1);
    }

    #[test]
    fn bbr_takes_over_for_good_after_the_first_loss() {
        let now = Instant::now();
        let bbr = Arc::new(Bbr3Config::default());
        let mut path = Adaptive {
            inner: Arc::new(CubicConfig::default()).build(now, 1200),
            bbr,
            mtu: 1200,
            stage: Stage::Instant,
            losses: LossRate::new(now),
            best: BestSpeed::new(now),
            queue: Queue::Short,
        };
        assert!(path.metrics().pacing_rate.is_none(), "CUBIC sets no rate");
        lose_one(&mut path, now);
        assert!(path.metrics().pacing_rate.is_some(), "BBR does");
        lose_one(&mut path, now);
        assert_eq!(path.stage, Stage::Settled);
    }

    #[test]
    fn a_jam_is_drained_and_a_short_silence_is_not() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let shortest = Duration::from_millis(50);
        let config = Arc::new(AdaptiveConfig::default());
        let mut path = Adaptive {
            inner: Arc::new(Bbr3Config::default()).build(start, 1200),
            bbr: config.0.clone(),
            mtu: 1200,
            stage: Stage::Settled,
            losses: LossRate::new(start),
            best: BestSpeed::new(start),
            queue: Queue::Short,
        };
        // Nothing for two seconds, and then the usual round trip again.
        path.watch_queue(at(2_000), at(0), shortest);
        path.watch_queue(at(2_050), at(2_000), shortest);
        path.watch_queue(at(2_600), at(2_550), shortest);
        assert_eq!(path.queue, Queue::Short);

        // Packets keep coming, each much too late.
        path.watch_queue(at(5_000), at(3_000), shortest);
        path.watch_queue(at(5_600), at(3_100), shortest);
        assert!(path.is_draining());
        assert_eq!(path.window(), DRAIN_PACKETS * 1200);
        path.watch_queue(at(9_000), at(4_000), shortest);
        assert!(path.is_draining(), "sent before, so it waited in the jam");
        path.watch_queue(at(9_100), at(9_000), shortest);
        assert_eq!(path.queue, Queue::Short);
        assert!(path.window() > DRAIN_PACKETS * 1200);
    }

    #[test]
    fn only_heavy_losses_count() {
        let now = Instant::now();
        let mut rate = LossRate::new(now);
        rate.current = (100_000, 1_000);
        assert!(!rate.is_high());
        rate.advance(now + LOSS_SPAN);
        rate.current = (100_000, 4_000);
        assert!(rate.is_high());
        rate.advance(now + 2 * LOSS_SPAN);
        rate.advance(now + 3 * LOSS_SPAN);
        assert!(!rate.is_high(), "old losses are forgotten");
    }

    #[test]
    fn the_best_speed_is_remembered_for_two_probes() {
        let now = Instant::now();
        let mut best = BestSpeed::new(now);
        best.update(now, 300);
        best.update(now + SPEED_SPAN, 250);
        assert_eq!(best.get(), 300);
        best.update(now + 2 * SPEED_SPAN, 240);
        assert_eq!(best.get(), 250);
    }
}
