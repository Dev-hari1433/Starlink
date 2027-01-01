use std::process::ExitCode;

use clap::Parser;
use starlink_cli::{
    args::{Cli, Command},
    bench, commands,
};
use starlink_core::RuntimeProfile;
use tracing_subscriber::EnvFilter;

// Avoids the system allocator's global locks under multi-gigabit TLS.
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let profile = RuntimeProfile::from(cli.device.profile);
    match profile.build_runtime() {
        Ok(runtime) => runtime.block_on(run(cli)),
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("starlink=warn")),
        )
        .with_writer(std::io::stderr)
        .init();
    let result = match cli.command {
        Command::Send(args) => commands::send(&cli.device, args).await,
        Command::Receive(args) => commands::receive(&cli.device, args).await,
        Command::Discover => commands::discover(&cli.device).await,
        Command::Doctor => commands::doctor(&cli.device).await,
        Command::Bench(args) => bench::run(&args).await,
        Command::BenchLive(args) => commands::bench_live(&cli.device, args).await,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
