//! Precise timers while a transfer runs.
//!
//! Windows wakes sleeping threads on a 15.6 ms tick by default. BBR paces its
//! packets with much shorter sleeps and reaches about an eighth of its speed
//! on such a clock, so transfers ask for 1 ms.

/// Keeps timers precise for as long as it lives. Does nothing where timers
/// always are.
#[derive(Debug)]
pub struct PreciseTimers(());

impl PreciseTimers {
    pub fn request() -> Self {
        #[cfg(windows)]
        windows::begin();
        Self(())
    }
}

impl Drop for PreciseTimers {
    fn drop(&mut self) {
        #[cfg(windows)]
        windows::end();
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod windows {
    use std::{mem, sync::Once};
    use windows_sys::Win32::{
        Media::{timeBeginPeriod, timeEndPeriod},
        System::Threading::{
            GetCurrentProcess, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
            ProcessPowerThrottling, SetProcessInformation,
        },
    };

    const MILLISECONDS: u32 = 1;

    /// Windows 11 ignores the request of a process whose windows are hidden,
    /// unless it opts out.
    fn keep_when_minimized() {
        let state = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
            StateMask: 0,
        };
        // SAFETY: `state` is a valid structure of the size passed along, and
        // the pseudo handle of this process needs no closing. Older versions
        // of Windows refuse the call, which changes nothing.
        unsafe {
            SetProcessInformation(
                GetCurrentProcess(),
                ProcessPowerThrottling,
                (&raw const state).cast(),
                mem::size_of_val(&state) as u32,
            );
        }
    }

    pub fn begin() {
        static OPT_OUT: Once = Once::new();
        OPT_OUT.call_once(keep_when_minimized);
        // SAFETY: takes a number only; paired with `timeEndPeriod` in `end`.
        unsafe { timeBeginPeriod(MILLISECONDS) };
    }

    pub fn end() {
        // SAFETY: as above; the system counts requests.
        unsafe { timeEndPeriod(MILLISECONDS) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[tokio::test]
    async fn short_sleeps_stay_short() {
        let _precise = PreciseTimers::request();
        let started = Instant::now();
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let average = started.elapsed() / 20;
        // On the default Windows clock this is about 15 ms.
        assert!(average < Duration::from_millis(8), "{average:?}");
    }
}
