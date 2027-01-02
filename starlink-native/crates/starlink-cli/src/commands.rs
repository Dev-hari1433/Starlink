use std::path::PathBuf;

use starlink_core::{
    AcceptPolicy, CodeReach, Direction, NodeConfig, NodeEvent, PayloadSource, PeerTarget,
    StarlinkNode, TransferState,
};
use tokio::sync::broadcast::error::RecvError;

use crate::{
    CliError,
    args::{BenchLiveArgs, DeviceArgs, ReceiveArgs, SendArgs},
    ui,
};

fn default_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"]
        .iter()
        .find_map(|key| std::env::var(key).ok())
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Starlink device".to_owned())
}

/// Per-user state directory following each platform's convention.
fn default_state_dir() -> Result<PathBuf, CliError> {
    let var = |key: &str| std::env::var_os(key).filter(|value| !value.is_empty());
    let base = if cfg!(windows) {
        var("LOCALAPPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|home| PathBuf::from(home).join("Library/Application Support"))
    } else {
        var("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| var("HOME").map(|home| PathBuf::from(home).join(".local/state")))
    };
    base.map(|base| base.join("starlink"))
        .ok_or(CliError::Usage("no home directory found; pass --state-dir"))
}

fn node_config(device: &DeviceArgs, download_dir: PathBuf) -> Result<NodeConfig, CliError> {
    let state_dir = match &device.state_dir {
        Some(dir) => dir.clone(),
        None => default_state_dir()?,
    };
    let name = device.name.clone().unwrap_or_else(default_name);
    let mut config = NodeConfig::new(name, state_dir, download_dir);
    if let Some(relay) = &device.relay {
        config.relays = relay.clone();
    }
    config.rendezvous = device.rendezvous.clone();
    config.profile = device.profile.into();
    config.advertise_loopback = device.loopback;
    config.bonding = !device.no_bond;
    Ok(config)
}

fn peer_target(text: &str) -> PeerTarget {
    // The app marks tickets of a device that waits for files with "to:".
    let text = text.trim();
    let text = text.strip_prefix("to:").unwrap_or(text);
    if text.starts_with("starlink1:") {
        PeerTarget::Ticket(text.to_owned())
    } else if text.len() == 64 {
        PeerTarget::Nearby(text.to_owned())
    } else {
        PeerTarget::Code(text.to_owned())
    }
}

/// `starlink send`
pub async fn send(device: &DeviceArgs, args: SendArgs) -> Result<(), CliError> {
    let mut config = node_config(device, PathBuf::from("."))?;
    config.mode = args.mode.into();
    config.lanes = args.lanes.unwrap_or(config.profile.default_lanes());
    let node = start(device, config).await?;
    let sources = args.paths.into_iter().map(PayloadSource::Path).collect();
    let outcome = async {
        let id = match args.to {
            Some(to) => node.send(sources, peer_target(&to)).await?,
            None => {
                let share = node.share(sources).await?;
                println!("Ticket: {}", share.ticket);
                if let Some(code) = &share.code {
                    println!("Code:   {code}");
                }
                println!("On the other device: starlink receive --ticket <TICKET or CODE>");
                share.transfer_id
            }
        };
        follow(&node, Some(&id)).await
    }
    .await;
    node.shutdown().await;
    outcome
}

/// `starlink bench-live`
pub async fn bench_live(device: &DeviceArgs, args: BenchLiveArgs) -> Result<(), CliError> {
    let target = peer_target(&args.to);
    let mut config = node_config(device, PathBuf::from("."))?;
    config.mode = args.mode.into();
    config.lanes = config.profile.default_lanes();
    let node = start(device, config).await?;
    let outcome = async {
        let id = node.speed_test(target).await?;
        follow(&node, Some(&id)).await
    }
    .await;
    node.shutdown().await;
    outcome
}

/// `starlink receive`
pub async fn receive(device: &DeviceArgs, args: ReceiveArgs) -> Result<(), CliError> {
    let mut config = node_config(device, args.out)?;
    config.mode = args.mode.into();
    config.lan_port = args.port;
    if args.accept_all {
        config.accept = AcceptPolicy::AcceptAll;
        config.auto_confirm_sas = true;
    }
    let node = start(device, config).await?;
    let outcome = async {
        match args.ticket {
            Some(ticket) => {
                let id = node.receive_from(peer_target(&ticket)).await?;
                follow(&node, Some(&id)).await
            }
            None => {
                let inbox = node.open_inbox().await?;
                println!("Device: {}", node.device_id());
                println!("Ticket: {}", inbox.ticket);
                if let Some(code) = &inbox.code {
                    println!("Code:   {code}");
                }
                println!("On the other device: starlink send --to <TICKET or CODE> <FILES>");
                println!("Waiting for files. Press Ctrl+C to stop.");
                follow(&node, None).await
            }
        }
    }
    .await;
    node.shutdown().await;
    outcome
}

async fn start(device: &DeviceArgs, config: NodeConfig) -> Result<StarlinkNode, CliError> {
    let node = StarlinkNode::start(config).await?;
    let extra = device.extra_adapter.clone();
    node.set_extra_network(extra.map(starlink_core::ExtraNetwork::Adapter));
    Ok(node)
}

/// `starlink discover`
pub async fn discover(device: &DeviceArgs) -> Result<(), CliError> {
    let node = StarlinkNode::start(node_config(device, PathBuf::from("."))?).await?;
    let mut events = node.subscribe_events();
    println!("Looking for nearby devices. Press Ctrl+C to stop.");
    loop {
        let event = tokio::select! {
            _ = tokio::signal::ctrl_c() => break,
            event = events.recv() => event,
        };
        let describe = |verb: &str, peer: &starlink_core::NearbyDevice| {
            println!(
                "{verb} {} · {} · {} · protocol {}",
                ui::printable(&peer.name),
                peer.device_id,
                peer.addresses.join(", "),
                peer.protocol_version
            );
        };
        match event {
            Ok(NodeEvent::PeerDiscovered(peer)) => describe("+", &peer),
            Ok(NodeEvent::PeerUpdated(peer)) => describe("~", &peer),
            Ok(NodeEvent::PeerLost { device_id }) => println!("- {device_id}"),
            Err(RecvError::Closed) => break,
            _ => {}
        }
    }
    node.shutdown().await;
    Ok(())
}

/// `starlink doctor`
pub async fn doctor(device: &DeviceArgs) -> Result<(), CliError> {
    let node = StarlinkNode::start(node_config(device, PathBuf::from("."))?).await?;
    let report = node.doctor().await;
    node.shutdown().await;
    print!("{}", ui::doctor(&report));
    Ok(())
}

/// Shows progress and answers prompts. Returns when `only` ends, or on Ctrl+C.
async fn follow(node: &StarlinkNode, only: Option<&str>) -> Result<(), CliError> {
    let mut events = node.subscribe_events();
    let mut telemetry = node.subscribe_telemetry();
    // Catches anything that happened before subscribing.
    if let Some(id) = only {
        let state = node.snapshot(id)?.state;
        if state.is_terminal() {
            return report(node, id, &state);
        }
    }
    let mut hint = String::new();
    let concerns = |id: &str| only.is_none_or(|only| only == id);
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                eprintln!("\nStopped. Unfinished transfers can be resumed.");
                return Ok(());
            }
            event = telemetry.recv() => if let Ok(event) = event
                && concerns(&event.transfer_id)
                && matches!(event.state, TransferState::Transferring | TransferState::Paused)
            {
                ui::status_line(&ui::progress(&event));
                if event.bytes_per_sec > 0 && !event.bottleneck_hint.is_empty() {
                    hint = event.bottleneck_hint;
                }
            },
            event = events.recv() => match event {
                Ok(NodeEvent::StateChanged { transfer_id, state, .. }) if concerns(&transfer_id) => {
                    if state.is_terminal() {
                        let result = report(node, &transfer_id, &state);
                        let hint = std::mem::take(&mut hint);
                        if !hint.is_empty() && result.is_ok() {
                            println!("  {hint}");
                        }
                        match (only, result) {
                            (Some(_), result) => return result,
                            (None, Err(error)) => eprintln!("{error}"),
                            (None, Ok(())) => {}
                        }
                    } else if state == TransferState::Reconnecting {
                        eprintln!("\nConnection lost, reconnecting…");
                    }
                }
                Ok(NodeEvent::OfferReceived {
                    transfer_id, peer_name, file_count, total_bytes, preview, ..
                }) if concerns(&transfer_id) => {
                    let question = format!(
                        "{} wants to send {file_count} file(s), {}:\n  {}\nAccept?",
                        ui::printable(&peer_name),
                        ui::bytes(total_bytes),
                        ui::printable(&preview.join(", ")),
                    );
                    if ui::confirm(question).await {
                        node.accept(&transfer_id)?;
                    } else {
                        node.reject(&transfer_id)?;
                    }
                }
                Ok(NodeEvent::SasChallenge {
                    transfer_id, peer_name, code, needs_confirmation, ..
                }) if concerns(&transfer_id) => {
                    let peer_name = ui::printable(&peer_name);
                    if needs_confirmation {
                        let question = format!(
                            "Verification code with {peer_name}: {code}\nDoes the other screen show the same code?"
                        );
                        let same = ui::confirm(question).await;
                        node.confirm_sas(&transfer_id, same)?;
                    } else {
                        eprintln!("Verification code with {peer_name}: {code}");
                    }
                }
                Ok(NodeEvent::PathChanged { transfer_id, previous, current })
                    if concerns(&transfer_id) =>
                {
                    eprintln!("\nPath changed: {previous} -> {current}");
                }
                Ok(NodeEvent::CodeReachChanged { code, reach }) => {
                    let place = match reach {
                        CodeReach::Anywhere => "from anywhere",
                        CodeReach::Publishing | CodeReach::LocalNetwork => "on this network only",
                    };
                    eprintln!("Code {code} works {place}.");
                }
                Err(RecvError::Closed) => return Ok(()),
                Err(RecvError::Lagged(_)) => if let Some(id) = only {
                    let state = node.snapshot(id)?.state;
                    if state.is_terminal() {
                        return report(node, id, &state);
                    }
                },
                Ok(_) => {}
            },
        }
    }
}

/// Such as ` · over LAN Kernel TCP (Wi-Fi + USB)`.
fn route(done: &starlink_core::TransferSnapshot) -> String {
    let networks = match done.networks.as_slice() {
        [] | [_] => String::new(),
        several => format!(" ({})", several.join(" + ")),
    };
    done.transport
        .map_or_else(String::new, |kind| format!(" · over {kind}{networks}"))
}

fn report(node: &StarlinkNode, id: &str, state: &TransferState) -> Result<(), CliError> {
    ui::status_line("");
    let done = node.snapshot(id)?;
    match state {
        TransferState::Completed => {
            let verb = match done.direction {
                Direction::Send => "Sent",
                Direction::Receive => "Received",
            };
            if done.speed_test {
                println!(
                    "Link speed test: {:.0} Mbit/s ({:.1} MB/s) without disks{}",
                    done.average_gbps() * 1e3,
                    done.average_gbps() * 125.0,
                    route(&done),
                );
                return Ok(());
            }
            println!(
                "{verb} {} file(s), {} · {:.2} Gbps · verified in {:.2} ms{}",
                done.file_count,
                ui::bytes(done.total_bytes),
                done.average_gbps(),
                done.verify_ms,
                route(&done),
            );
            for path in done.saved_paths.iter().take(10) {
                println!("  {}", ui::printable(path));
            }
            if done.saved_paths.len() > 10 {
                println!("  … and {} more", done.saved_paths.len() - 10);
            }
            Ok(())
        }
        TransferState::Failed(error) => Err(CliError::Unfinished(error.to_string())),
        _ => Err(CliError::Unfinished("cancelled".to_owned())),
    }
}
