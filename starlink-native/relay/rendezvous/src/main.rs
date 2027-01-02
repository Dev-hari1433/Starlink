use std::net::SocketAddr;

use clap::Parser;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

/// Starlink rendezvous service.
///
/// Speaks plain HTTP; put a server that adds HTTPS in front of it, as
/// `docker-compose.yml` does.
#[derive(Parser)]
#[command(version, about)]
struct Args {
    #[arg(long, env = "RENDEZVOUS_LISTEN", default_value = "127.0.0.1:8081")]
    listen: SocketAddr,
    /// Trust the client address in `X-Forwarded-For`
    #[arg(long, env = "RENDEZVOUS_BEHIND_PROXY")]
    behind_proxy: bool,
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    let args = Args::parse();
    let listener = TcpListener::bind(args.listen).await?;
    tracing::info!(address = %listener.local_addr()?, "ready");
    tokio::select! {
        result = starlink_rendezvous::serve(listener, args.behind_proxy) => result,
        () = stop_signal() => Ok(()),
    }
}

/// Docker stops containers with SIGTERM.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
