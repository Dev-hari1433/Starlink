use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use starlink_core::{RelayPolicy, RuntimeProfile, TransportMode, parse_relay_url};

/// Fast, encrypted, resumable file transfer between your devices.
#[derive(Debug, Parser)]
#[command(name = "starlink", version, about)]
pub struct Cli {
    #[command(flatten)]
    pub device: DeviceArgs,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Clone, Args)]
pub struct DeviceArgs {
    /// Name shown to other devices [default: the host name]
    #[arg(long, global = true)]
    pub name: Option<String>,
    /// Where the device identity and checkpoints live
    #[arg(long, global = true, value_name = "DIR")]
    pub state_dir: Option<PathBuf>,
    /// Relay for networks without a direct path: `public`, `none`, or a URL
    #[arg(long, global = true, value_parser = parse_relay)]
    pub relay: Option<RelayPolicy>,
    /// Service that finds codes over the internet [default: beside your own relay]
    #[arg(long, global = true, value_name = "URL")]
    pub rendezvous: Option<String>,
    /// How much memory and how many threads to use
    #[arg(long, global = true, value_enum, default_value = "desktop")]
    pub profile: Profile,
    /// Use one network only, even if several join the two devices
    #[arg(long, global = true)]
    pub no_bond: bool,
    /// Adapter to use next to the default one, for tests
    #[arg(long, global = true, hide = true)]
    pub extra_adapter: Option<String>,
    /// Also put 127.0.0.1 into tickets, for tests on one machine
    #[arg(long, global = true, hide = true)]
    pub loopback: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Profile {
    Desktop,
    /// What phones use: 32 MiB of buffers, 2 threads, files written in order
    Mobile,
}

impl From<Profile> for RuntimeProfile {
    fn from(profile: Profile) -> Self {
        match profile {
            Profile::Desktop => Self::Desktop,
            Profile::Mobile => Self::Mobile,
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Send files or folders
    Send(SendArgs),
    /// Receive files
    Receive(ReceiveArgs),
    /// Watch for devices on the local network
    Discover,
    /// Check network adapters, relay, NAT and disk
    Doctor,
    /// Measure encrypted end-to-end throughput on this machine
    Bench(BenchArgs),
    /// Measure the real connection to another device, without either disk
    BenchLive(BenchLiveArgs),
}

#[derive(Debug, Args)]
pub struct BenchLiveArgs {
    /// Ticket, 6-character code, or device id from `starlink discover`
    #[arg(long, value_name = "TICKET-OR-CODE")]
    pub to: String,
    #[arg(long, value_enum, default_value = "auto")]
    pub mode: Mode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Mode {
    Auto,
    Lan,
    Quic,
}

impl From<Mode> for TransportMode {
    fn from(mode: Mode) -> Self {
        match mode {
            Mode::Auto => Self::Auto,
            Mode::Lan => Self::LanTcpOnly,
            Mode::Quic => Self::QuicOnly,
        }
    }
}

#[derive(Debug, Args)]
pub struct SendArgs {
    #[arg(required = true)]
    pub paths: Vec<PathBuf>,
    #[arg(long, value_enum, default_value = "auto")]
    pub mode: Mode,
    /// Most parallel data lanes [default: 6, or 4 with --profile mobile]
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=8))]
    pub lanes: Option<u32>,
    /// Print a ticket and wait for the receiver (the default without --to)
    #[arg(long, conflicts_with = "to")]
    pub ticket: bool,
    /// Ticket, 6-character code, or device id from `starlink discover`
    #[arg(long, value_name = "TICKET-OR-CODE")]
    pub to: Option<String>,
}

#[derive(Debug, Args)]
pub struct ReceiveArgs {
    /// Destination folder
    #[arg(long, default_value = ".", value_name = "DIR")]
    pub out: PathBuf,
    #[arg(long, value_enum, default_value = "auto")]
    pub mode: Mode,
    /// Take every offer without asking, including from unknown devices
    #[arg(long)]
    pub accept_all: bool,
    /// Ticket or 6-character code shown by the sender
    #[arg(long, value_name = "TICKET-OR-CODE")]
    pub ticket: Option<String>,
    /// Fixed LAN port [default: any free port]
    #[arg(long, default_value_t = 0)]
    pub port: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum BenchTransport {
    All,
    LanTcp,
    Quic,
}

#[derive(Debug, Args)]
pub struct BenchArgs {
    #[arg(long, default_value_t = 1024, value_parser = clap::value_parser!(u32).range(8..=65_536))]
    pub size_mb: u32,
    #[arg(long, value_enum, default_value = "all")]
    pub transport: BenchTransport,
    /// Also measure real files, disk to disk
    #[arg(long)]
    pub disk: bool,
    #[arg(long, default_value_t = 6, value_parser = clap::value_parser!(u32).range(1..=8))]
    pub lanes: u32,
}

fn parse_relay(text: &str) -> Result<RelayPolicy, String> {
    match text {
        "public" => Ok(RelayPolicy::Public),
        "none" => Ok(RelayPolicy::Disabled),
        url => parse_relay_url(url)
            .map(|url| RelayPolicy::Custom(vec![url]))
            .map_err(|_| "expected `public`, `none` or a relay URL".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn command_line_is_consistent() {
        Cli::command().debug_assert();
        let parsed =
            Cli::try_parse_from(["starlink", "send", "a", "--mode", "lan", "--lanes", "9"]);
        assert!(parsed.is_err());
        let parsed = Cli::try_parse_from(["starlink", "bench", "--transport", "lan-tcp", "--disk"]);
        assert!(parsed.is_ok());
    }
}
