//! One transfer over several networks at the same time.
//!
//! Every network is a [`Link`] of its own. All of them take blocks from one
//! queue, so each carries as much as it can. [`Scheduler`] knows which block is
//! under way where: it takes blocks back from a network that broke or went
//! silent, and keeps slow networks from holding up the end. [`Bundle`] keeps
//! the conversation going while single networks come and go.

use std::{
    collections::{HashMap, HashSet},
    future::poll_fn,
    sync::Arc,
    task::Poll,
    time::{Duration, Instant},
};

use starlink_protocol::ControlFrame;

use crate::{
    link::{Link, Lost},
    transfer::Transfer,
};

/// A connection of a running session.
pub(crate) type PathId = u32;

/// The main connection moves when it was silent for this long...
const SILENT: Duration = Duration::from_millis(1500);
/// ...while another one was heard within this time.
const LIVELY: Duration = Duration::from_millis(800);

/// What came in over one of the connections.
#[derive(Debug)]
pub(crate) enum Heard {
    Frame(ControlFrame),
    /// This connection ended; others go on.
    Gone(PathId),
}

/// All connections of one session. Messages go out over the main one and are
/// understood from any.
pub(crate) struct Bundle<'a> {
    main: &'a mut Link,
    main_id: PathId,
    others: Vec<(PathId, Link)>,
    /// Carry no data any more, but may still have something to say.
    retired: HashSet<PathId>,
    next: PathId,
    moved: bool,
    transfer: Arc<Transfer>,
}

impl<'a> Bundle<'a> {
    /// The main connection is path 0.
    pub fn new(main: &'a mut Link, transfer: Arc<Transfer>) -> Self {
        Self {
            main,
            main_id: 0,
            others: Vec::new(),
            retired: HashSet::new(),
            next: 1,
            moved: false,
            transfer,
        }
    }

    pub fn get(&self, path: PathId) -> Option<&Link> {
        if path == self.main_id {
            return Some(self.main);
        }
        let mut others = self.others.iter();
        others.find(|(id, _)| *id == path).map(|(_, link)| link)
    }

    /// Changes whenever more file data came in, over any connection.
    pub fn arrived(&self) -> u64 {
        let others = self.others.iter().map(|(_, link)| link);
        std::iter::once(&*self.main)
            .chain(others)
            .map(Link::pulse)
            .sum()
    }

    pub fn add(&mut self, link: Link) -> PathId {
        let id = self.next;
        self.next += 1;
        self.others.push((id, link));
        self.publish();
        id
    }

    pub fn is_bonded(&self) -> bool {
        self.live() > 1
    }

    fn live(&self) -> usize {
        1 + self.others.len() - self.retired.len()
    }

    /// Whether messages took another way since the last call. Some may be lost
    /// then, so the caller repeats what the other side must know.
    pub fn take_moved(&mut self) -> bool {
        std::mem::take(&mut self.moved)
    }

    pub async fn send(&self, frame: ControlFrame) -> Result<(), Lost> {
        match self.main.send(frame).await {
            // `recv` notices it too, and everything important is repeated.
            Err(_) if !self.others.is_empty() => Ok(()),
            result => result,
        }
    }

    /// See [`Link::mention`].
    pub fn mention(&self, frame: ControlFrame) -> bool {
        self.main.mention(frame)
    }

    /// Cancel-safe.
    pub async fn recv(&mut self) -> Result<Heard, Lost> {
        let (id, frame) = poll_fn(|context| {
            if let Poll::Ready(frame) = self.main.poll_recv(context) {
                return Poll::Ready((self.main_id, frame));
            }
            for (id, link) in &mut self.others {
                if let Poll::Ready(frame) = link.poll_recv(context) {
                    return Poll::Ready((*id, frame));
                }
            }
            Poll::Pending
        })
        .await;
        match frame {
            Ok(frame) => Ok(Heard::Frame(frame)),
            Err(lost) => self.remove(id, lost).map(|()| Heard::Gone(id)),
        }
    }

    fn remove(&mut self, id: PathId, lost: Lost) -> Result<(), Lost> {
        tracing::debug!(id, reason = %lost.0, "one network less");
        if id == self.main_id && !self.replace_main() {
            return Err(lost);
        }
        self.others.retain(|(other, _)| *other != id);
        self.retired.remove(&id);
        self.publish();
        if self.live() == 0 { Err(lost) } else { Ok(()) }
    }

    /// Puts the liveliest other connection in the first place.
    fn replace_main(&mut self) -> bool {
        let best = self
            .others
            .iter()
            .enumerate()
            .min_by_key(|(_, (id, link))| {
                let is_retired = self.retired.contains(id);
                (is_retired, !link.is_lan(), link.silent_for())
            })
            .map(|(position, _)| position);
        let Some((id, link)) = best.and_then(|position| self.others.get_mut(position)) else {
            return false;
        };
        std::mem::swap(self.main, link);
        std::mem::swap(&mut self.main_id, id);
        self.moved = true;
        true
    }

    /// Stops using a connection whose data lanes broke. What it still has to
    /// say, such as that the other person cancelled, is heard.
    pub async fn retire(&mut self, id: PathId, reason: String) -> Result<(), Lost> {
        let known = id == self.main_id || self.others.iter().any(|(other, _)| *other == id);
        if !known || !self.retired.insert(id) {
            return Ok(());
        }
        if self.live() == 0 {
            for (_, link) in &mut self.others {
                if let Some(word) = link.last_word().await {
                    self.main.stash(word);
                    break;
                }
            }
            return Err(Lost(reason));
        }
        if id == self.main_id {
            self.replace_main();
        }
        self.publish();
        Ok(())
    }

    /// Looks whether messages still get through. Call it several times a second.
    pub fn check(&mut self) {
        // QUIC next to TCP shares its network. When that hiccups, TCP stays.
        let lively = self.others.iter().any(|(id, link)| {
            !self.retired.contains(id)
                && link.silent_for() < LIVELY
                && (link.is_lan() || !self.main.is_lan())
        });
        let is_better = !self.main.is_lan()
            && self
                .others
                .iter()
                .any(|(id, link)| !self.retired.contains(id) && link.is_lan());
        if (lively && self.main.silent_for() > SILENT) || is_better {
            tracing::debug!(is_better, "another network becomes the main one");
            self.replace_main();
            self.publish();
        }
    }

    fn publish(&self) {
        let others = self
            .others
            .iter()
            .filter(|(id, _)| !self.retired.contains(id));
        let others = others.map(|(id, link)| (*id, link));
        self.transfer
            .set_paths(std::iter::once((self.main_id, &*self.main)).chain(others));
    }
}

/// Before the first answer, a network gets this long.
const FIRST_ANSWER: Duration = Duration::from_secs(3);
/// A network that owes answers for this much longer than usual is stuck.
const LATE: f64 = 4.0;
const MIN_LATE: Duration = Duration::from_millis(800);
const MAX_LATE: Duration = Duration::from_secs(10);
/// Only networks heard within this time prove that the other side works.
const ALIVE: Duration = Duration::from_millis(600);
/// Speeds are averaged over about this long.
const RATE_WINDOW: f64 = 1.0;
const RATE_SAMPLE: Duration = Duration::from_millis(200);

/// At most this many blocks are sent twice because their lane is stuck...
const TAIL_BLOCKS: usize = 4;
/// ...and not before they took this long.
const TAIL_STALL: Duration = Duration::from_millis(400);

#[derive(Debug)]
struct Load {
    /// Blocks that the other side has not confirmed, with their size.
    under_way: HashMap<u32, (Instant, u64)>,
    bytes: u64,
    /// Confirmed bytes per second.
    rate: f64,
    sample: (Instant, u64),
    last_answer: Option<Instant>,
}

impl Load {
    fn new(now: Instant) -> Self {
        Self {
            under_way: HashMap::new(),
            bytes: 0,
            rate: 0.0,
            sample: (now, 0),
            last_answer: None,
        }
    }

    fn take(&mut self, index: u32) -> Option<u64> {
        let (_, bytes) = self.under_way.remove(&index)?;
        self.bytes -= bytes;
        Some(bytes)
    }

    /// Time until everything under way, and `more`, is confirmed.
    fn eta(&self, more: u64) -> Option<f64> {
        (self.rate > 0.0).then(|| (self.bytes + more) as f64 / self.rate)
    }

    fn is_late(&self, now: Instant) -> bool {
        let Some(oldest) = self.under_way.values().map(|(since, _)| *since).min() else {
            return false;
        };
        let waiting = now.saturating_duration_since(self.last_answer.unwrap_or(oldest).max(oldest));
        let limit = match (self.last_answer, self.eta(0)) {
            (Some(_), Some(eta)) => Duration::from_secs_f64((eta * LATE).min(60.0)),
            _ => FIRST_ANSWER,
        };
        waiting > limit.clamp(MIN_LATE, MAX_LATE)
    }
}

/// Which block travels over which network.
#[derive(Debug, Default)]
pub(crate) struct Scheduler {
    paths: HashMap<PathId, Load>,
    /// Blocks sent a second time at the end.
    hedged: HashSet<u32>,
    /// Bytes that no network has taken yet.
    left: u64,
}

impl Scheduler {
    pub fn new(left: u64) -> Self {
        Self {
            left,
            ..Self::default()
        }
    }

    pub fn add(&mut self, path: PathId, now: Instant) {
        self.paths.insert(path, Load::new(now));
    }

    /// `path` takes a block.
    pub fn assign(&mut self, path: PathId, index: u32, bytes: u64, now: Instant) {
        self.left = self.left.saturating_sub(bytes);
        if let Some(load) = self.paths.get_mut(&path)
            && load.under_way.insert(index, (now, bytes)).is_none()
        {
            load.bytes += bytes;
        }
    }

    /// `path` did not send the block after all.
    pub fn give_back(&mut self, path: PathId, index: u32) {
        if let Some(load) = self.paths.get_mut(&path)
            && let Some(bytes) = load.take(index)
        {
            self.left += bytes;
        }
    }

    /// The other side has the block, whichever network brought it.
    pub fn confirmed(&mut self, index: u32, now: Instant) {
        for load in self.paths.values_mut() {
            if let Some(bytes) = load.take(index) {
                load.last_answer = Some(now);
                load.sample.1 += bytes;
            }
        }
    }

    /// Updates the speeds.
    pub fn measure(&mut self, now: Instant) {
        for load in self.paths.values_mut() {
            let (since, bytes) = load.sample;
            let elapsed = now.saturating_duration_since(since);
            if elapsed < RATE_SAMPLE || (bytes == 0 && load.under_way.is_empty()) {
                continue;
            }
            let (seconds, speed) = (elapsed.as_secs_f64(), bytes as f64);
            let weight = if load.rate > 0.0 {
                (seconds / RATE_WINDOW).min(1.0)
            } else {
                1.0
            };
            load.rate += (speed / seconds - load.rate) * weight;
            load.sample = (now, 0);
        }
    }

    fn take_all(&mut self, path: PathId) -> Vec<u32> {
        let Some(load) = self.paths.get_mut(&path) else {
            return Vec::new();
        };
        self.left += std::mem::take(&mut load.bytes);
        let mut blocks: Vec<u32> = load.under_way.drain().map(|(index, _)| index).collect();
        blocks.sort_unstable();
        blocks
    }

    /// Forgets a broken network. Returns the blocks that others must send.
    pub fn remove(&mut self, path: PathId) -> Vec<u32> {
        let blocks = self.take_all(path);
        self.paths.remove(&path);
        blocks
    }

    /// Blocks on networks that stopped answering while others still do. They
    /// must be sent again.
    pub fn overdue(&mut self, now: Instant) -> Vec<u32> {
        let alive = |load: &Load| {
            load.last_answer
                .is_some_and(|at| now.duration_since(at) < ALIVE)
        };
        let late: Vec<PathId> = self
            .paths
            .iter()
            .filter(|(path, load)| {
                let mut others = self.paths.iter().filter(|(other, _)| other != path);
                load.is_late(now) && others.any(|(_, other)| alive(other))
            })
            .map(|(path, _)| *path)
            .collect();
        let mut blocks = Vec::new();
        for path in late {
            tracing::debug!(path, "no answer, sending its blocks elsewhere");
            if let Some(load) = self.paths.get_mut(&path) {
                // It is as good as standing still until it answers again.
                load.rate /= 4.0;
            }
            blocks.extend(self.take_all(path));
        }
        blocks
    }

    /// Whether `path` would bring one more block of `bytes` before the other
    /// networks could finish everything without it.
    pub fn is_worth(&self, path: PathId, bytes: u64) -> bool {
        let Some(own) = self.paths.get(&path).and_then(|load| load.eta(bytes)) else {
            return true;
        };
        let others = self.paths.iter().filter(|(other, _)| **other != path);
        let (mut rate, mut ahead) = (0.0, self.left);
        for (_, load) in others {
            rate += load.rate;
            ahead += load.bytes;
        }
        rate <= 0.0 || own <= ahead.max(bytes) as f64 / rate + 0.02
    }

    /// At the end, when every block is under way: those that a faster network
    /// would bring sooner, each of them once.
    pub fn stragglers(&mut self) -> Vec<u32> {
        let mut blocks = Vec::new();
        for (path, load) in &self.paths {
            let Some(own) = load.eta(0) else { continue };
            let sooner = self.paths.iter().any(|(other, faster)| {
                other != path && faster.eta(load.bytes).is_some_and(|eta| eta * 2.0 < own)
            });
            if sooner && !load.under_way.is_empty() {
                blocks.extend(load.under_way.keys().copied());
            }
        }
        blocks.retain(|index| self.hedged.insert(*index));
        blocks.sort_unstable();
        blocks
    }

    /// At the very end, when every block is under way: those that one stuck
    /// lane holds up while the others have nothing left to do, each of them
    /// once. The first copy to arrive counts.
    pub fn stalled(&mut self, now: Instant) -> Vec<u32> {
        let under_way: usize = self.paths.values().map(|load| load.under_way.len()).sum();
        if under_way > TAIL_BLOCKS {
            return Vec::new();
        }
        let mut blocks = Vec::new();
        for load in self.paths.values() {
            // On a slow network, every block takes long.
            let usual = Duration::from_secs_f64((load.eta(0).unwrap_or_default() * 2.0).min(60.0));
            let limit = usual.max(TAIL_STALL);
            let late = load.under_way.iter().filter(|(_, (since, _))| {
                load.last_answer.is_some() && now.saturating_duration_since(*since) > limit
            });
            blocks.extend(late.map(|(index, _)| *index));
        }
        blocks.retain(|index| self.hedged.insert(*index));
        blocks.sort_unstable();
        blocks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    /// Two networks that confirm blocks of 1 MiB at a fixed pace.
    struct Race {
        scheduler: Scheduler,
        now: Instant,
        next: u32,
        sent: Vec<Vec<u32>>,
    }

    impl Race {
        fn new(left: u64) -> Self {
            let now = Instant::now();
            let mut scheduler = Scheduler::new(left);
            scheduler.add(0, now);
            scheduler.add(1, now);
            Self {
                scheduler,
                now,
                next: 0,
                sent: vec![Vec::new(), Vec::new()],
            }
        }

        fn assign(&mut self, path: PathId) {
            self.scheduler.assign(path, self.next, MIB, self.now);
            self.sent[path as usize].push(self.next);
            self.next += 1;
        }

        /// Path 0 confirms every `fast` ms, path 1 every `slow` ms, if at all.
        fn run(&mut self, ms: u64, fast: u64, slow: Option<u64>) {
            for step in 1..=ms {
                self.now += Duration::from_millis(1);
                for (path, pace) in [(0u32, Some(fast)), (1, slow)] {
                    if pace.is_some_and(|pace| step % pace == 0) {
                        let index = self.sent[path as usize].remove(0);
                        self.scheduler.confirmed(index, self.now);
                        self.assign(path);
                    }
                }
                self.scheduler.measure(self.now);
            }
        }
    }

    #[test]
    fn a_silent_network_gives_its_blocks_back() {
        let mut race = Race::new(10_000 * MIB);
        for path in [0, 1, 0, 1, 1] {
            race.assign(path);
        }
        race.run(2000, 10, Some(20));
        assert_eq!(race.scheduler.overdue(race.now), Vec::<u32>::new());
        let stuck = race.sent[1].clone();
        race.run(700, 10, None);
        assert_eq!(
            race.scheduler.overdue(race.now),
            Vec::<u32>::new(),
            "a moment is fine"
        );
        race.run(300, 10, None);
        assert_eq!(race.scheduler.overdue(race.now), stuck);
        assert_eq!(
            race.scheduler.overdue(race.now),
            Vec::<u32>::new(),
            "only once"
        );
    }

    #[test]
    fn a_receiver_that_pauses_is_not_a_broken_network() {
        let mut race = Race::new(10_000 * MIB);
        for path in [0, 1, 0, 1] {
            race.assign(path);
        }
        race.run(1000, 10, Some(20));
        // Nobody answers, for example while its disk is busy.
        race.now += Duration::from_secs(5);
        assert_eq!(race.scheduler.overdue(race.now), Vec::<u32>::new());
    }

    #[test]
    fn a_slow_network_does_not_hold_up_the_end() {
        let mut race = Race::new(10_000 * MIB);
        for path in [0, 1, 0, 1] {
            race.assign(path);
        }
        race.run(3000, 10, Some(500));
        assert!(race.scheduler.is_worth(1, MIB), "plenty is left");
        race.scheduler.left = 10 * MIB;
        assert!(!race.scheduler.is_worth(1, MIB), "the other is done sooner");
        assert!(race.scheduler.is_worth(0, MIB));
        let slow = race.sent[1].clone();
        assert_eq!(race.scheduler.stragglers(), slow);
        assert_eq!(
            race.scheduler.stragglers(),
            Vec::<u32>::new(),
            "sent twice at most"
        );
    }

    #[test]
    fn a_broken_network_returns_exactly_what_it_owes() {
        let mut race = Race::new(100 * MIB);
        for path in [0, 1, 1, 0] {
            race.assign(path);
        }
        race.scheduler.confirmed(1, race.now);
        assert_eq!(race.scheduler.remove(1), [2]);
        assert_eq!(race.scheduler.remove(1), Vec::<u32>::new());
        assert!(race.scheduler.is_worth(0, MIB));
    }
}
