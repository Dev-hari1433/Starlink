//! Finds out how many lanes a local network really benefits from.
//!
//! On Wi-Fi, a transfer starts with four TCP lanes: after a loss, one lane slows
//! down and the others go on. A cable loses nothing, so two are enough. More are added one step at a time and kept
//! only if the whole transfer became clearly faster, because additional lanes
//! soon compete with each other for the same air time.

use std::time::{Duration, Instant};

const FIRST_LANES: usize = 4;
const FIRST_CABLE_LANES: usize = 2;
const STEP: usize = 2;
/// On a cable, or within one device, nothing competes for air time. There, more
/// lanes than this only cost processor time.
pub(crate) const CABLE_LANES: usize = 4;
/// No Wi-Fi answers this fast.
const CABLE_RTT: Duration = Duration::from_micros(500);
/// A step must bring more than this.
const GAIN: f64 = 1.15;
/// Lanes are added only while the network answers this fast: a longer round
/// trip means that its queues are full already.
const QUICK: Duration = Duration::from_millis(10);
/// A speed is measured over at least this time...
const MIN_WINDOW: Duration = Duration::from_millis(100);
/// ...and this much data, or this long.
const WINDOW_BYTES: u64 = 64 * 1024 * 1024;
const WINDOW: Duration = Duration::from_secs(1);
/// Pause after a step that did not help. Doubles every time.
const REST: Duration = Duration::from_secs(10);
/// Above this share of lost data, ordinary TCP cannot fill a Wi-Fi link,
/// however many lanes it has.
const LOSSY: f64 = 0.0005;
/// Losses count for this long.
const LOSS_MEMORY: Duration = Duration::from_secs(3);
/// QUIC lanes that multiply the speed by this carry the data alone.
const TAKEOVER: f64 = 2.0;
/// QUIC needs less time than that to show what it can do.
const ASSIST_WINDOW: Duration = Duration::from_millis(500);
/// TCP finds the speed of a network by overflowing its queues. What is lost
/// during this first moment says nothing about the network.
const START: Duration = Duration::from_millis(400);
/// The loss rate is known this long after that.
const LOSS_WINDOW: Duration = Duration::from_millis(200);
/// How long a requested QUIC connection may take.
const ASSIST_TIMEOUT: Duration = Duration::from_secs(6);

/// What the sender should do now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    /// Let this many TCP lanes work. None, once QUIC took over.
    Lanes(usize),
    /// Open a QUIC connection next to TCP, then call [`Ramp::assisted`].
    RequestAssist,
    /// Let the QUIC lanes rest; they did not help.
    DropAssist,
}

/// The network as seen during one observation.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct View {
    /// Payload bytes sent so far, over all lanes.
    pub bytes: u64,
    pub rtt: Option<Duration>,
    /// Bytes that TCP sent, and sent again, so far.
    pub sent: u64,
    pub resent: u64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    /// Measuring the current setup.
    Steady,
    /// Two more lanes on trial, against this speed.
    MoreLanes(f64),
    /// Waiting for the QUIC connection since this moment.
    Requested(Instant, f64),
    /// QUIC lanes on trial, against this speed.
    Assist(f64),
    /// QUIC turned out so much faster that TCP would only hold it up: its
    /// lanes would still be busy with their last blocks when all else is done.
    QuicOnly,
}

#[derive(Debug)]
pub(crate) struct Ramp {
    lanes: usize,
    first: usize,
    max_lanes: usize,
    may_assist: bool,
    phase: Phase,
    window: (Instant, u64),
    began: Instant,
    /// Best speed of TCP alone over a whole window. Progress comes in blocks,
    /// so a shorter look can miss most of it.
    best: f64,
    /// `sent` and `resent` when the start was over, and that moment.
    settled: Option<(Instant, u64, u64)>,
    /// More lanes did not help last time.
    enough_lanes: bool,
    rest: Duration,
    resting_until: Option<Instant>,
}

impl Ramp {
    /// `rtt` is the round trip before the transfer, if it is known.
    pub fn new(now: Instant, max_lanes: usize, may_assist: bool, rtt: Option<Duration>) -> Self {
        let first = if rtt.is_some_and(|rtt| rtt < CABLE_RTT) {
            FIRST_CABLE_LANES
        } else {
            FIRST_LANES
        };
        let first = first.min(max_lanes);
        Self {
            lanes: first,
            first,
            max_lanes,
            may_assist,
            phase: Phase::Steady,
            window: (now, 0),
            began: now,
            best: 0.0,
            settled: None,
            enough_lanes: false,
            rest: REST,
            resting_until: None,
        }
    }

    pub fn lanes(&self) -> usize {
        self.lanes
    }

    /// Starts measuring afresh, for example after a pause.
    pub fn restart(&mut self, now: Instant, bytes: u64) {
        self.window = (now, bytes);
    }

    /// The QUIC lanes work from now on.
    pub fn assisted(&mut self, now: Instant, bytes: u64) {
        if let Phase::Requested(_, before) = self.phase {
            self.phase = Phase::Assist(before);
            self.restart(now, bytes);
        }
    }

    /// The QUIC lanes are gone. Returns how many TCP lanes go on alone.
    pub fn alone(&mut self, now: Instant, bytes: u64) -> usize {
        if !matches!(self.phase, Phase::Steady | Phase::MoreLanes(_)) {
            self.phase = Phase::Steady;
        }
        self.may_assist = false;
        self.lanes = self.lanes.max(self.first);
        self.restart(now, bytes);
        self.lanes
    }

    /// Called often; answers when something should change.
    pub fn observe(&mut self, now: Instant, view: View) -> Option<Step> {
        if self.phase == Phase::Steady
            && self.max_lanes > CABLE_LANES
            && view.rtt.is_some_and(|rtt| rtt < CABLE_RTT)
        {
            self.max_lanes = CABLE_LANES;
        }
        let (since, from) = self.window;
        let elapsed = now.saturating_duration_since(since);
        let moved = view.bytes.saturating_sub(from);
        if self.phase == Phase::QuicOnly {
            return None;
        }
        if let Phase::Requested(asked, _) = self.phase {
            if now.saturating_duration_since(asked) > ASSIST_TIMEOUT {
                self.may_assist = false;
                self.phase = Phase::Steady;
                self.restart(now, view.bytes);
            }
            return None;
        }
        let (lossy, known) = self.judge_loss(now, view);
        if lossy
            && known
            && self.may_assist
            && self.phase == Phase::Steady
            && elapsed >= ASSIST_WINDOW
        {
            self.restart(now, view.bytes);
            self.phase = Phase::Requested(now, self.best.max(moved as f64 / elapsed.as_secs_f64()));
            return Some(Step::RequestAssist);
        }
        let enough = match self.phase {
            Phase::Assist(_) => ASSIST_WINDOW,
            _ => WINDOW,
        };
        if elapsed < MIN_WINDOW || (moved < WINDOW_BYTES && elapsed < enough) {
            return None;
        }
        self.restart(now, view.bytes);
        let speed = moved as f64 / elapsed.as_secs_f64();
        if matches!(self.phase, Phase::Steady | Phase::MoreLanes(_)) {
            self.best = self.best.max(speed);
        }
        match self.phase {
            Phase::MoreLanes(before) if speed > before * GAIN => {
                self.phase = Phase::Steady;
                self.next(now, speed, view, lossy)
            }
            Phase::MoreLanes(_) => {
                self.phase = Phase::Steady;
                self.enough_lanes = true;
                self.lanes -= STEP.min(self.lanes - 1);
                Some(Step::Lanes(self.lanes))
            }
            Phase::Assist(before) => {
                self.phase = Phase::Steady;
                // One connection is enough; it is not asked for again.
                self.may_assist = false;
                if speed > before * TAKEOVER {
                    self.phase = Phase::QuicOnly;
                    self.lanes = 0;
                    return Some(Step::Lanes(0));
                }
                (speed <= before * GAIN).then_some(Step::DropAssist)
            }
            Phase::Steady | Phase::Requested(..) | Phase::QuicOnly => {
                self.next(now, speed, view, lossy)
            }
        }
    }

    /// Whether the network loses data by itself, and whether that is certain.
    fn judge_loss(&mut self, now: Instant, view: View) -> (bool, bool) {
        if now.saturating_duration_since(self.began) < START {
            return (false, false);
        }
        let (since, sent, resent) = *self.settled.get_or_insert((now, view.sent, view.resent));
        let sent = view.sent.saturating_sub(sent).max(1) as f64;
        let loss = view.resent.saturating_sub(resent) as f64 / sent;
        let age = now.saturating_duration_since(since);
        if age >= LOSS_MEMORY {
            // One bad moment does not make a bad network.
            self.settled = Some((now, view.sent, view.resent));
        }
        let known = age >= LOSS_WINDOW;
        (loss > LOSSY, known)
    }

    fn next(&mut self, now: Instant, speed: f64, view: View, lossy: bool) -> Option<Step> {
        if moved_nothing(speed) || self.resting_until.is_some_and(|until| now < until) {
            return None;
        }
        if self.resting_until.take().is_some() {
            self.enough_lanes = false;
        }
        // Lanes that recover from losses leave room for others.
        let quick = lossy || view.rtt.is_none_or(|rtt| rtt < QUICK);
        if self.lanes < self.max_lanes && quick && !self.enough_lanes {
            self.lanes = (self.lanes + STEP).min(self.max_lanes);
            self.phase = Phase::MoreLanes(speed);
            return Some(Step::Lanes(self.lanes));
        }
        self.resting_until = Some(now + self.rest);
        self.rest *= 2;
        None
    }
}

fn moved_nothing(speed: f64) -> bool {
    speed < 1.0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `ramp` for `seconds` on a network whose speed in MB/s depends on
    /// the lanes, and returns every step.
    struct Simulation {
        now: Instant,
        bytes: u64,
        ramp: Ramp,
        rtt: Duration,
        loss: f64,
        /// Lost at the very start.
        overflow: u64,
        quic: bool,
    }

    impl Simulation {
        fn new(max_lanes: usize, rtt_ms: u64, loss: f64) -> Self {
            let now = Instant::now();
            Self {
                now,
                bytes: 0,
                ramp: Ramp::new(now, max_lanes, true, None),
                rtt: Duration::from_millis(rtt_ms),
                loss,
                overflow: 0,
                quic: false,
            }
        }

        fn run(&mut self, seconds: u64, speed: impl Fn(usize, bool) -> u64) -> Vec<Step> {
            let mut steps = Vec::new();
            for _ in 0..seconds * 20 {
                self.now += Duration::from_millis(50);
                self.bytes += speed(self.ramp.lanes(), self.quic) * 50_000;
                let view = View {
                    bytes: self.bytes,
                    rtt: Some(self.rtt),
                    sent: self.bytes,
                    resent: self.overflow + (self.bytes as f64 * self.loss) as u64,
                };
                if let Some(step) = self.ramp.observe(self.now, view) {
                    match step {
                        Step::RequestAssist => {
                            self.quic = true;
                            self.ramp.assisted(self.now, self.bytes);
                        }
                        Step::DropAssist => self.quic = false,
                        Step::Lanes(_) => {}
                    }
                    steps.push(step);
                }
            }
            steps
        }
    }

    #[test]
    fn fast_ethernet_gets_all_lanes_within_a_moment() {
        let mut ethernet = Simulation::new(6, 1, 0.0);
        let steps = ethernet.run(1, |lanes, _| 500 * lanes as u64);
        assert_eq!(steps, [Step::Lanes(6)]);
    }

    #[test]
    fn a_cable_keeps_four_lanes_without_trials() {
        let mut cable = Simulation::new(6, 0, 0.0);
        assert_eq!(cable.ramp.lanes(), 4);
        assert_eq!(cable.run(30, |lanes, _| 1000 * lanes as u64), []);
        assert_eq!(Simulation::new(2, 0, 0.0).run(30, |_, _| 1000), []);
    }

    #[test]
    fn wifi_keeps_four_lanes_and_tries_again_rarely() {
        let mut wifi = Simulation::new(6, 3, 0.0);
        let steps = wifi.run(9, |_, _| 50);
        assert_eq!(steps, [Step::Lanes(6), Step::Lanes(4)]);
        let steps = wifi.run(60, |_, _| 50);
        assert_eq!(steps.len(), 4, "{steps:?}");
        // Full queues: not even a trial.
        assert_eq!(Simulation::new(6, 25, 0.0).run(20, |_, _| 50), []);
    }

    #[test]
    fn a_lossy_network_gets_help_from_quic() {
        let mut lossy = Simulation::new(6, 10, 0.003);
        let speed = |_, quic| if quic { 50 } else { 9 };
        let steps = lossy.run(5, speed);
        assert_eq!(steps, [Step::RequestAssist, Step::Lanes(0)]);
        assert!(lossy.quic);
        // The disk is the limit: QUIC changes nothing and rests again.
        let mut useless = Simulation::new(6, 10, 0.003);
        let steps = useless.run(5, |_, _| 9);
        assert_eq!(steps[..2], [Step::RequestAssist, Step::DropAssist]);
    }

    #[test]
    fn an_overflow_at_the_start_is_no_lossy_network() {
        let mut clean = Simulation::new(6, 25, 0.0);
        clean.overflow = 2_000_000;
        assert_eq!(clean.run(20, |_, _| 30), []);
    }

    #[test]
    fn a_lossy_network_without_quic_gets_more_lanes() {
        let mut lossy = Simulation::new(6, 10, 0.003);
        lossy.ramp.may_assist = false;
        let steps = lossy.run(5, |lanes, _| 9 * lanes as u64);
        assert_eq!(steps, [Step::Lanes(6)]);
    }

    #[test]
    fn an_unanswered_request_is_given_up() {
        let now = Instant::now();
        let mut ramp = Ramp::new(now, 2, true, None);
        let view = |bytes| View {
            bytes,
            rtt: None,
            sent: bytes,
            resent: bytes / 100,
        };
        let at = |secs| now + Duration::from_secs(secs);
        let started = now + Duration::from_millis(500);
        assert_eq!(ramp.observe(started, view(500)), None);
        assert_eq!(ramp.observe(at(1), view(1000)), Some(Step::RequestAssist));
        assert_eq!(ramp.observe(at(5), view(5000)), None);
        for second in 8..30 {
            assert_eq!(ramp.observe(at(second), view(second * 1000)), None);
        }
    }
}
