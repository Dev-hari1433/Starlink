//! Measures how hard a device works, as opposed to how long a job takes.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::transfer::lock;

/// Adds up the time during which at least one job was running, and the bytes
/// that those jobs moved.
#[derive(Debug, Default)]
pub(crate) struct BusyMeter(Mutex<State>);

#[derive(Debug, Default)]
struct State {
    running: u32,
    since: Option<Instant>,
    busy: Duration,
    bytes: u64,
}

/// A job in progress; ends when dropped.
#[derive(Debug)]
pub(crate) struct Busy<'a>(&'a BusyMeter);

impl BusyMeter {
    pub fn start(&self) -> Busy<'_> {
        let mut state = lock(&self.0);
        state.running += 1;
        state.since.get_or_insert_with(Instant::now);
        Busy(self)
    }

    /// Busy time and bytes so far.
    pub fn totals(&self) -> (Duration, u64) {
        let state = lock(&self.0);
        let current = state.since.map_or(Duration::ZERO, |since| since.elapsed());
        (state.busy + current, state.bytes)
    }
}

impl Busy<'_> {
    /// Ends the job and counts what it moved.
    pub fn moved(self, bytes: u64) {
        lock(&self.0.0).bytes += bytes;
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        let mut state = lock(&self.0.0);
        state.running -= 1;
        if state.running == 0
            && let Some(since) = state.since.take()
        {
            state.busy += since.elapsed();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_jobs_count_once() {
        let meter = BusyMeter::default();
        let started = Instant::now();
        let (first, second) = (meter.start(), meter.start());
        std::thread::sleep(Duration::from_millis(20));
        first.moved(5);
        std::thread::sleep(Duration::from_millis(20));
        second.moved(7);
        let (busy, bytes) = meter.totals();
        assert!(busy >= Duration::from_millis(40) && busy <= started.elapsed());
        assert_eq!(bytes, 12);
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(meter.totals().0, busy, "idle time does not count");
    }
}
