//! Finds out what a transfer is waiting for, and says it in plain words.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

use starlink_protocol::control::Gauges;
use starlink_transport::TransportKind;

use crate::{Direction, telemetry::WINDOW, transfer::Transfer};

/// Shown when the router or a firewall keeps two nearby devices apart.
pub const LAN_BLOCKED_HINT: &str = "Same Wi-Fi direct port blocked by firewall — running on slower Internet path. Allow Starlink on Private Networks for max speed.";

/// A disk that works this much of the time cannot go faster.
const DISK_LIMIT_PCT: u8 = 80;
/// Lanes that wait this much for the sender's disk are held up by it.
const STARVED_PCT: u8 = 25;
/// From this round trip on, a relay counts as distant.
const DISTANT_RELAY_MS: f64 = 100.0;
/// Share of lost data worth mentioning.
const LOSS_PCT: f64 = 1.0;

/// Everything that is measured by counting, at one moment.
#[derive(Debug, Clone, Copy, Default)]
struct Totals {
    socket_bytes: u64,
    disk_bytes: u64,
    disk_busy: Duration,
    fsync: Duration,
    pool_wait: Duration,
    starved: Duration,
    tcp_sent: u64,
    tcp_resent: u64,
}

/// What happened during about the last second.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Profile {
    /// `false` until a whole second was seen.
    pub settled: bool,
    pub wire_mbps: f64,
    /// Speed of this device's disk while it was busy.
    pub disk_mbps: f64,
    pub disk_busy_pct: u8,
    pub fsync_ms: u32,
    pub pool_wait_pct: u8,
    pub starved_pct: u8,
    /// Share of the data that TCP had to send again.
    pub tcp_loss_pct: f64,
}

/// Turns the counters of one transfer into rates.
#[derive(Default)]
pub(crate) struct Profiler {
    samples: VecDeque<(Instant, Totals)>,
}

fn percent(part: Duration, whole: f64) -> u8 {
    (part.as_secs_f64() * 100.0 / whole.max(1e-9)).clamp(0.0, 100.0) as u8
}

fn megabits(bytes: u64, seconds: f64) -> f64 {
    if seconds > 0.0 {
        bytes as f64 * 8.0 / seconds / 1e6
    } else {
        0.0
    }
}

impl Profiler {
    pub fn update(&mut self, now: Instant, transfer: &Transfer) -> Profile {
        use std::sync::atomic::{AtomicU64, Ordering};
        let stats = &transfer.stats;
        let load = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        let time = |counter: &AtomicU64| Duration::from_micros(load(counter));
        let (disk_busy, disk_bytes) = stats.disk.totals();
        let totals = Totals {
            socket_bytes: load(&stats.socket_bytes),
            disk_bytes,
            disk_busy,
            fsync: time(&stats.fsync_us),
            pool_wait: time(&stats.pool_wait_us),
            starved: time(&stats.starved_us),
            tcp_sent: load(&stats.tcp_sent),
            tcp_resent: load(&stats.tcp_resent),
        };
        let lanes = transfer.active_lanes() + transfer.assist_lanes();
        self.observe(now, totals, lanes)
    }

    fn observe(&mut self, now: Instant, totals: Totals, lanes: u32) -> Profile {
        self.samples.push_back((now, totals));
        while self
            .samples
            .get(1)
            .is_some_and(|(at, _)| now.duration_since(*at) >= WINDOW)
        {
            self.samples.pop_front();
        }
        let Some((from, before)) = self.samples.front() else {
            return Profile::default();
        };
        let elapsed = now.duration_since(*from).as_secs_f64();
        if elapsed <= 0.0 {
            return Profile::default();
        }
        let busy = totals.disk_busy.saturating_sub(before.disk_busy);
        let lane_time = elapsed * f64::from(lanes.max(1));
        // The counters of a new connection start at zero again.
        let sent = totals.tcp_sent.saturating_sub(before.tcp_sent);
        let resent = totals.tcp_resent.saturating_sub(before.tcp_resent);
        Profile {
            settled: now.duration_since(*from) >= WINDOW,
            wire_mbps: megabits(totals.socket_bytes - before.socket_bytes, elapsed),
            disk_mbps: megabits(totals.disk_bytes - before.disk_bytes, busy.as_secs_f64()),
            disk_busy_pct: percent(busy, elapsed),
            fsync_ms: totals.fsync.saturating_sub(before.fsync).as_millis() as u32,
            pool_wait_pct: percent(totals.pool_wait.saturating_sub(before.pool_wait), lane_time),
            starved_pct: percent(totals.starved.saturating_sub(before.starved), lane_time),
            tcp_loss_pct: resent as f64 * 100.0 / sent.max(1) as f64,
        }
    }
}

/// What [`hint`] decides from.
#[derive(Debug, Clone, Default)]
pub(crate) struct Signals {
    pub direction: Option<Direction>,
    pub transport: Option<TransportKind>,
    /// Both devices are on the same local network.
    pub nearby: bool,
    pub lan_blocked: bool,
    pub speed_test: bool,
    pub public_relay: bool,
    pub rtt_ms: Option<f64>,
    pub local: Profile,
    /// Measured by this device and by the other one.
    pub gauges: Gauges,
    pub peer_gauges: Option<Gauges>,
}

/// Names what limits the speed right now.
pub(crate) fn hint(signals: &Signals) -> String {
    let Some(transport) = signals.transport else {
        return String::new();
    };
    if transport == TransportKind::QuicRelay {
        let rtt = signals.rtt_ms.unwrap_or_default();
        let relay = if signals.public_relay {
            "Public Relay"
        } else {
            "Custom Relay"
        };
        return if signals.lan_blocked {
            LAN_BLOCKED_HINT.to_owned()
        } else if rtt >= DISTANT_RELAY_MS {
            format!(
                "Routed through distant {relay} ({rtt:.0} ms RTT) — deploy regional relay or allow Private Firewall"
            )
        } else {
            format!(
                "Routed through {relay} ({rtt:.0} ms RTT) — a direct connection would be faster"
            )
        };
    }
    if !signals.local.settled {
        return "Measuring the connection".to_owned();
    }
    let sending = signals.direction == Some(Direction::Send);
    let peer = signals.peer_gauges.unwrap_or_default();
    let (sender, receiver) = if sending {
        (signals.gauges, peer)
    } else {
        (peer, signals.gauges)
    };
    let megabytes = |gauges: Gauges| gauges.disk_mbps / 8;
    if !signals.speed_test && receiver.disk_busy_pct >= DISK_LIMIT_PCT {
        let device = if receiver.is_phone {
            "phone"
        } else {
            "computer"
        };
        return format!(
            "Limited by Receiver {device} storage write speed ({} MB/s)",
            megabytes(receiver)
        );
    }
    let starved = !sending || signals.local.starved_pct >= STARVED_PCT;
    if !signals.speed_test && starved && sender.disk_busy_pct >= DISK_LIMIT_PCT {
        return format!("Sender disk read limited ({} MB/s)", megabytes(sender));
    }
    if signals.lan_blocked {
        return LAN_BLOCKED_HINT.to_owned();
    }
    if signals.local.tcp_loss_pct >= LOSS_PCT {
        return format!(
            "Weak Wi-Fi signal: {:.1}% of the data had to be sent again. Move closer to the router or use 5 GHz",
            signals.local.tcp_loss_pct
        );
    }
    if signals.nearby {
        "Running at full Wi-Fi/LAN capacity".to_owned()
    } else {
        "Running at full internet connection capacity".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settled() -> Profile {
        Profile {
            settled: true,
            ..Profile::default()
        }
    }

    #[test]
    fn rates_cover_about_a_second() {
        let (start, mut profiler) = (Instant::now(), Profiler::default());
        let mut last = Profile::default();
        for step in 0..=8u32 {
            let time = Duration::from_millis(250) * step;
            last = profiler.observe(
                start + time,
                Totals {
                    socket_bytes: u64::from(step) * 1_000_000,
                    disk_bytes: u64::from(step) * 1_000_000,
                    disk_busy: time / 2,
                    pool_wait: time,
                    ..Totals::default()
                },
                4,
            );
        }
        assert!(last.settled);
        assert!((last.wire_mbps - 32.0).abs() < 0.1, "{last:?}");
        assert!((last.disk_mbps - 64.0).abs() < 0.1, "{last:?}");
        assert_eq!((last.disk_busy_pct, last.pool_wait_pct), (50, 25));
    }

    #[test]
    fn hints_name_the_slowest_part() {
        let lan = Signals {
            direction: Some(Direction::Send),
            transport: Some(TransportKind::LanTcp),
            nearby: true,
            local: settled(),
            ..Signals::default()
        };
        assert_eq!(hint(&lan), "Running at full Wi-Fi/LAN capacity");
        let busy_phone = Gauges {
            disk_mbps: 544,
            disk_busy_pct: 97,
            is_phone: true,
            ..Gauges::default()
        };
        let slow_phone = Signals {
            peer_gauges: Some(busy_phone),
            ..lan.clone()
        };
        assert_eq!(
            hint(&slow_phone),
            "Limited by Receiver phone storage write speed (68 MB/s)"
        );
        let slow_source = Signals {
            gauges: busy_phone,
            local: Profile {
                starved_pct: 60,
                ..settled()
            },
            ..lan.clone()
        };
        assert_eq!(hint(&slow_source), "Sender disk read limited (68 MB/s)");
        let relay = Signals {
            transport: Some(TransportKind::QuicRelay),
            public_relay: true,
            rtt_ms: Some(185.2),
            ..lan.clone()
        };
        assert_eq!(
            hint(&relay),
            "Routed through distant Public Relay (185 ms RTT) — deploy regional relay or allow Private Firewall"
        );
        let blocked = Signals {
            transport: Some(TransportKind::QuicDirect),
            lan_blocked: true,
            ..lan
        };
        assert_eq!(hint(&blocked), LAN_BLOCKED_HINT);
    }
}
