use std::io;

use starlink_storage::MemoryProfile;
use starlink_transport::QuicWindows;

/// How many resources the engine may use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RuntimeProfile {
    /// 64 MiB of slabs, 8 I/O threads, one network thread per core.
    #[default]
    Desktop,
    /// 24 MiB of slabs, 2 I/O threads, 2 network threads, small QUIC windows.
    /// Keeps the engine far below the limits phones put on background work.
    Mobile,
}

impl RuntimeProfile {
    /// The right profile for the operating system this was compiled for.
    pub fn for_this_platform() -> Self {
        if cfg!(any(target_os = "android", target_os = "ios")) {
            Self::Mobile
        } else {
            Self::Desktop
        }
    }

    pub fn memory(self) -> MemoryProfile {
        match self {
            Self::Desktop => MemoryProfile::Desktop,
            Self::Mobile => MemoryProfile::Mobile,
        }
    }

    pub fn io_threads(self) -> usize {
        match self {
            Self::Desktop => 8,
            Self::Mobile => 2,
        }
    }

    pub fn default_lanes(self) -> u32 {
        match self {
            Self::Desktop => 4,
            Self::Mobile => 2,
        }
    }

    pub fn quic_windows(self) -> QuicWindows {
        match self {
            Self::Desktop => QuicWindows::LARGE,
            Self::Mobile => QuicWindows::SMALL,
        }
    }

    /// A Tokio runtime sized for this profile.
    pub fn build_runtime(self) -> io::Result<tokio::runtime::Runtime> {
        let mut builder = tokio::runtime::Builder::new_multi_thread();
        builder.enable_all().thread_name("starlink");
        if self == Self::Mobile {
            builder.worker_threads(2).max_blocking_threads(2);
        }
        builder.build()
    }
}
