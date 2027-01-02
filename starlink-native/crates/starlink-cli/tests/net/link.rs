//! Model of one direction of a bottleneck link: a rate limit with a finite
//! queue, a fixed delay, and random loss.

use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex, PoisonError},
    time::{Duration, Instant},
};

/// What a network between two devices does to packets.
#[derive(Debug, Clone, Copy)]
pub struct LinkProfile {
    pub name: &'static str,
    pub rtt: Duration,
    /// Share of packets that disappear, independent of load.
    pub loss: f64,
    pub megabits: f64,
    /// Longest time a packet waits in the router before the next is dropped.
    pub queue: Duration,
}

pub const WIFI: LinkProfile = LinkProfile {
    name: "Wi-Fi, 10 ms, 0.3% loss, 500 Mbit/s",
    rtt: Duration::from_millis(10),
    loss: 0.003,
    megabits: 500.0,
    queue: Duration::from_millis(20),
};

/// A laptop and a phone in one room: nothing is lost but what overflows the
/// small queue of the router.
pub const HOME: LinkProfile = LinkProfile {
    name: "Home Wi-Fi, 4 ms, small queue, 250 Mbit/s",
    rtt: Duration::from_millis(4),
    loss: 0.0,
    megabits: 250.0,
    queue: Duration::from_millis(6),
};

/// USB tethering of a phone with USB 3.
pub const USB: LinkProfile = LinkProfile {
    name: "USB, 1 ms, 900 Mbit/s",
    rtt: Duration::from_millis(1),
    loss: 0.0,
    megabits: 900.0,
    queue: Duration::from_millis(10),
};

/// Two networks that together carry 560 Mbit/s: what a Wi-Fi 5 laptop and a
/// phone with USB 2 reach.
pub const BOND_WIFI: LinkProfile = LinkProfile {
    name: "Wi-Fi, 4 ms, 260 Mbit/s",
    rtt: Duration::from_millis(4),
    loss: 0.0,
    megabits: 260.0,
    queue: Duration::from_millis(10),
};
pub const BOND_USB: LinkProfile = LinkProfile {
    name: "USB, 1 ms, 300 Mbit/s",
    rtt: Duration::from_millis(1),
    loss: 0.0,
    megabits: 300.0,
    queue: Duration::from_millis(10),
};

/// Mobile data with good reception.
pub const MOBILE_DATA: LinkProfile = LinkProfile {
    name: "Mobile data, 30 ms, 150 Mbit/s",
    rtt: Duration::from_millis(30),
    loss: 0.0,
    megabits: 150.0,
    queue: Duration::from_millis(60),
};

pub const MOBILE_WAN: LinkProfile = LinkProfile {
    name: "5G, 45 ms, 1% loss, 300 Mbit/s",
    rtt: Duration::from_millis(45),
    loss: 0.01,
    megabits: 300.0,
    queue: Duration::from_millis(60),
};

/// From this moment on, nothing gets through for two seconds, as when a phone's
/// radio sleeps; then 15% is lost for two more.
#[derive(Debug, Clone, Copy)]
pub struct Hiccup(pub Instant);

impl Hiccup {
    fn loss(self, now: Instant) -> f64 {
        match now.checked_duration_since(self.0).map(|d| d.as_secs()) {
            Some(0 | 1) => 1.0,
            Some(2 | 3) => 0.15,
            _ => 0.0,
        }
    }
}

struct Waiting<T> {
    packets: VecDeque<(Instant, T)>,
    /// When the line has sent everything accepted so far.
    line_free: Instant,
    random: u64,
    closed: bool,
}

/// One direction. `push` never blocks; `pop` returns packets when they arrive.
pub struct Link<T> {
    profile: LinkProfile,
    hiccup: Option<Hiccup>,
    waiting: Mutex<Waiting<T>>,
    changed: Condvar,
}

impl<T> Link<T> {
    pub fn new(profile: LinkProfile, hiccup: Option<Hiccup>, seed: u64) -> Arc<Self> {
        Arc::new(Self {
            profile,
            hiccup,
            waiting: Mutex::new(Waiting {
                packets: VecDeque::new(),
                line_free: Instant::now(),
                random: seed | 1,
                closed: false,
            }),
            changed: Condvar::new(),
        })
    }

    pub fn push(&self, packet: T, bytes: usize) {
        let now = Instant::now();
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        let start = waiting.line_free.max(now);
        if waiting.closed || start - now > self.profile.queue {
            return;
        }
        let airtime = bytes as f64 * 8.0 / (self.profile.megabits * 1e6);
        waiting.line_free = start + Duration::from_secs_f64(airtime);
        // xorshift64; a lost packet has used the line.
        waiting.random ^= waiting.random << 13;
        waiting.random ^= waiting.random >> 7;
        waiting.random ^= waiting.random << 17;
        let hiccup = self.hiccup.map_or(0.0, |hiccup| hiccup.loss(now));
        let loss = self.profile.loss.max(hiccup);
        if ((waiting.random >> 11) as f64 / (1u64 << 53) as f64) < loss {
            return;
        }
        let arrival = waiting.line_free + self.profile.rtt / 2;
        waiting.packets.push_back((arrival, packet));
        self.changed.notify_one();
    }

    /// Waits for the next packet to arrive. `None` once closed.
    pub fn pop(&self) -> Option<T> {
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if waiting.closed {
                return None;
            }
            let now = Instant::now();
            let wait = match waiting.packets.front() {
                Some((arrival, _)) if *arrival <= now => {
                    return waiting.packets.pop_front().map(|(_, packet)| packet);
                }
                Some((arrival, _)) => *arrival - now,
                None => Duration::from_millis(100),
            };
            waiting = self
                .changed
                .wait_timeout(waiting, wait)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    pub fn close(&self) {
        self.waiting
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .closed = true;
        self.changed.notify_all();
    }
}
