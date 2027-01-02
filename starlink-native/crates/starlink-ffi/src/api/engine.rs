use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, OnceLock},
};

use anyhow::Result;
use flutter_rust_bridge::frb;
use starlink_core::{
    AcceptPolicy, ExtraNetwork, NodeConfig, NodeEvent, PeerTarget, RelayPolicy, RuntimeProfile,
    StarlinkNode, TelemetryEvent, TransportMode, default_relays, parse_relay_url,
};
use tokio::{runtime::Runtime, sync::broadcast::error::RecvError};
use tracing_subscriber::EnvFilter;

use super::types::{
    CodeNotice, CodeOwner, CodeReach, Device, DiskSpeed, DoctorView, EngineConfig, FileView,
    InboxOffer, MemoryView, Mode, Payload, RouteChange, ShareOffer, Target, TransferView, WifiView,
};
use crate::frb_generated::StreamSink;

/// The engine runs on its own threads, sized for this kind of device.
fn runtime() -> Result<&'static Runtime> {
    static RUNTIME: OnceLock<std::io::Result<Runtime>> = OnceLock::new();
    match RUNTIME.get_or_init(|| RuntimeProfile::for_this_platform().build_runtime()) {
        Ok(runtime) => Ok(runtime),
        Err(error) => anyhow::bail!("cannot start the engine threads: {error}"),
    }
}

async fn on_runtime<T: Send + 'static>(
    work: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    runtime()?.spawn(work).await?
}

/// The relay that this build uses unless told otherwise. `None` stands for the
/// public relays.
#[frb(sync)]
pub fn default_relay_url() -> Option<String> {
    match default_relays() {
        RelayPolicy::Custom(urls) => urls.into_iter().next(),
        _ => None,
    }
}

/// This computer's Wi-Fi. Phones ask their own system instead.
pub async fn wifi_link() -> Option<WifiView> {
    let asked = runtime()
        .ok()?
        .spawn_blocking(starlink_core::wifi_link)
        .await;
    asked.ok().flatten().map(|link| WifiView {
        frequency_mhz: link.frequency_mhz,
        megabits: link.megabits,
    })
}

/// Completes and checks the address of a relay as typed by a person.
#[frb(sync)]
pub fn check_relay_url(text: String) -> Result<String> {
    Ok(parse_relay_url(&text)?)
}

/// One running device.
#[frb(opaque)]
pub struct Engine {
    node: Arc<StarlinkNode>,
}

impl Engine {
    pub async fn start(config: EngineConfig) -> Result<Engine> {
        // Fails when a log target exists already, as after a hot restart.
        let _ = tracing_subscriber::fmt()
            .with_env_filter(
                EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| EnvFilter::new("starlink=warn")),
            )
            .with_writer(std::io::stderr)
            .try_init();
        let profile = RuntimeProfile::for_this_platform();
        let mut node = NodeConfig::new(config.device_name, config.state_dir, config.download_dir);
        // Both engines always run, so that the mode can change at any time.
        node.mode = TransportMode::Auto;
        node.profile = profile;
        node.lanes = profile.default_lanes();
        node.discovery = config.discovery;
        node.accept = AcceptPolicy::AcceptTrusted;
        if !config.internet {
            node.relays = RelayPolicy::Disabled;
        } else if let Some(url) = config.relay_url {
            node.relays = RelayPolicy::Custom(vec![parse_relay_url(&url)?]);
        }
        let node = on_runtime(async move { Ok(StarlinkNode::start(node).await?) }).await?;
        node.set_mode(config.mode.into());
        Ok(Engine {
            node: Arc::new(node),
        })
    }

    /// Runs `work` with the node on the engine's threads.
    #[frb(ignore)]
    async fn with<T, F>(&self, work: impl FnOnce(Arc<StarlinkNode>) -> F) -> Result<T>
    where
        T: Send + 'static,
        F: Future<Output = Result<T>> + Send + 'static,
    {
        on_runtime(work(self.node.clone())).await
    }

    #[frb(sync)]
    pub fn device_id(&self) -> String {
        self.node.device_id()
    }

    #[frb(sync)]
    pub fn set_mode(&self, mode: Mode) {
        self.node.set_mode(mode.into());
    }

    #[frb(sync)]
    pub fn set_download_dir(&self, dir: String) {
        self.node.set_download_dir(dir);
    }

    /// A network to use next to Wi-Fi for transfers across the internet:
    /// `Network.getNetworkHandle()` of mobile data on Android. `None` ends it.
    #[frb(sync)]
    pub fn set_mobile_network(&self, handle: Option<i64>) {
        // Android passes an unsigned number in a signed one.
        let network = handle.map(|handle| ExtraNetwork::Android(handle.cast_unsigned()));
        self.node.set_extra_network(network);
    }

    /// Lets a computer use a second way into the internet, such as a tethered
    /// phone next to Wi-Fi, whenever it has one.
    #[frb(sync)]
    pub fn bond_internet(&self, wanted: bool) {
        self.node.bond_internet(wanted);
    }

    /// Whether Wi-Fi and a cable may carry a transfer together.
    #[frb(sync)]
    pub fn set_bonding(&self, wanted: bool) {
        self.node.set_bonding(wanted);
    }

    /// The networks this device is on right now, such as `Wi-Fi` and `USB`.
    pub async fn links(&self) -> Vec<String> {
        let links = self.with(|_| async {
            let links = tokio::task::spawn_blocking(starlink_core::links).await?;
            Ok(links.into_iter().map(ToOwned::to_owned).collect())
        });
        links.await.unwrap_or_default()
    }

    /// Writes `mebibytes` into the save folder and removes them again.
    pub async fn measure_disk(&self, mebibytes: u32) -> Result<DiskSpeed> {
        self.with(move |node| async move {
            let speed = node.measure_disk(mebibytes).await?;
            Ok(DiskSpeed {
                usual: speed.usual,
                direct: speed.direct,
            })
        })
        .await
    }

    /// Sends all transfers whenever one changes state, and every 250 ms while
    /// data moves. Never once per packet.
    pub fn watch_transfers(&self, sink: StreamSink<Vec<TransferView>>) -> Result<()> {
        let node = self.node.clone();
        runtime()?.spawn(async move {
            let mut events = node.subscribe_events();
            let mut telemetry = node.subscribe_telemetry();
            let mut live: HashMap<String, TelemetryEvent> = HashMap::new();
            let mut order: HashMap<String, usize> = HashMap::new();
            loop {
                let mut views: Vec<TransferView> = node
                    .transfers()
                    .into_iter()
                    .map(|snapshot| {
                        let live = live.get(&snapshot.transfer_id);
                        TransferView::new(snapshot, live)
                    })
                    .collect();
                for view in &views {
                    let next = order.len();
                    order.entry(view.id.clone()).or_insert(next);
                }
                // The newest first.
                views.sort_by_key(|view| std::cmp::Reverse(order.get(&view.id).copied()));
                if sink.add(views).is_err() {
                    return;
                }
                let closed = tokio::select! {
                    event = events.recv() => matches!(event, Err(RecvError::Closed)),
                    event = telemetry.recv() => match event {
                        Ok(event) => {
                            live.insert(event.transfer_id.clone(), event);
                            false
                        }
                        Err(error) => matches!(error, RecvError::Closed),
                    },
                };
                // One update covers everything that happened at the same time.
                while events.try_recv().is_ok() {}
                while let Ok(event) = telemetry.try_recv() {
                    live.insert(event.transfer_id.clone(), event);
                }
                if closed {
                    return;
                }
            }
        });
        Ok(())
    }

    /// Tells the moment a connection moves, for example from a relay to direct.
    pub fn watch_routes(&self, sink: StreamSink<RouteChange>) -> Result<()> {
        let mut events = self.node.subscribe_events();
        runtime()?.spawn(async move {
            loop {
                match events.recv().await {
                    Ok(NodeEvent::PathChanged {
                        transfer_id,
                        previous,
                        current,
                    }) => {
                        let change = RouteChange {
                            transfer_id,
                            previous: previous.into(),
                            current: current.into(),
                        };
                        if sink.add(change).is_err() {
                            return;
                        }
                    }
                    Err(RecvError::Closed) => return,
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                }
            }
        });
        Ok(())
    }

    /// Sends the list of nearby devices whenever it changes.
    pub fn watch_nearby(&self, sink: StreamSink<Vec<Device>>) -> Result<()> {
        let node = self.node.clone();
        runtime()?.spawn(async move {
            let mut events = node.subscribe_events();
            loop {
                let mut devices: Vec<Device> =
                    node.nearby_devices().into_iter().map(Into::into).collect();
                devices.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
                if sink.add(devices).is_err() {
                    return;
                }
                loop {
                    match events.recv().await {
                        Ok(
                            NodeEvent::PeerDiscovered(_)
                            | NodeEvent::PeerUpdated(_)
                            | NodeEvent::PeerLost { .. },
                        )
                        | Err(RecvError::Lagged(_)) => break,
                        Err(RecvError::Closed) => return,
                        Ok(_) => {}
                    }
                }
            }
        });
        Ok(())
    }

    /// Tells how far the codes of this device reach, and how the search for an
    /// entered code goes.
    pub fn watch_codes(&self, sink: StreamSink<CodeNotice>) -> Result<()> {
        let mut events = self.node.subscribe_events();
        runtime()?.spawn(async move {
            loop {
                let notice = match events.recv().await {
                    Ok(NodeEvent::CodeReachChanged { code, reach }) => CodeNotice {
                        code,
                        reach: Some(reach.into()),
                        stage: None,
                    },
                    Ok(NodeEvent::CodeSearch { code, stage }) => CodeNotice {
                        code,
                        reach: None,
                        stage: Some(stage.into()),
                    },
                    Err(RecvError::Closed) => return,
                    Ok(_) | Err(RecvError::Lagged(_)) => continue,
                };
                if sink.add(notice).is_err() {
                    return;
                }
            }
        });
        Ok(())
    }

    /// From where a code of this device can be found right now.
    #[frb(sync)]
    pub fn code_reach(&self, code: String) -> Option<CodeReach> {
        self.node.code_reach(&code).map(Into::into)
    }

    /// Finds the device that shows `code`, without connecting. Fails after a
    /// few seconds with the reason.
    pub async fn find_code(&self, code: String) -> Result<CodeOwner> {
        self.with(|node| async move { Ok(node.find_code(&code).await?.into()) })
            .await
    }

    /// Shows a code under which others can send files to this device. Calling
    /// it again returns the same code.
    pub async fn open_inbox(&self) -> Result<InboxOffer> {
        self.with(|node| async move {
            let inbox = node.open_inbox().await?;
            Ok(InboxOffer {
                code: inbox.code,
                ticket: inbox.ticket,
            })
        })
        .await
    }

    #[frb(sync)]
    pub fn close_inbox(&self) {
        self.node.close_inbox();
    }

    /// Lets one other device send to this one without comparing codes.
    pub async fn receive_ticket(&self) -> Result<String> {
        self.with(|node| async move { Ok(node.receive_ticket().await?) })
            .await
    }

    /// Offers files to whoever enters the ticket or the code.
    pub async fn share(&self, payloads: Vec<Payload>) -> Result<ShareOffer> {
        self.with(|node| async move {
            let sources = payloads.into_iter().map(Into::into).collect();
            let share = node.share(sources).await?;
            Ok(ShareOffer {
                transfer_id: share.transfer_id,
                ticket: share.ticket,
                code: share.code,
            })
        })
        .await
    }

    /// Changes what a waiting share offers; its ticket and code stay. Returns
    /// the id of the new transfer.
    pub async fn replace_share(
        &self,
        transfer_id: String,
        payloads: Vec<Payload>,
    ) -> Result<String> {
        self.with(|node| async move {
            let sources = payloads.into_iter().map(Into::into).collect();
            Ok(node.replace_share(&transfer_id, sources).await?)
        })
        .await
    }

    /// Returns the id of the new transfer.
    pub async fn send(&self, payloads: Vec<Payload>, target: Target) -> Result<String> {
        self.with(|node| async move {
            let sources = payloads.into_iter().map(Into::into).collect();
            Ok(node.send(sources, PeerTarget::from(target)).await?)
        })
        .await
    }

    /// Sends 256 MiB from memory to memory, to measure the connection without
    /// either disk. Returns the id of the new transfer.
    pub async fn speed_test(&self, target: Target) -> Result<String> {
        self.with(|node| async move { Ok(node.speed_test(target.into()).await?) })
            .await
    }

    /// Fetches what another device shares. Returns the id of the new transfer.
    pub async fn receive_from(&self, target: Target) -> Result<String> {
        self.with(|node| async move { Ok(node.receive_from(target.into()).await?) })
            .await
    }

    #[frb(sync)]
    pub fn accept(&self, transfer_id: String) -> Result<()> {
        Ok(self.node.accept(&transfer_id)?)
    }

    #[frb(sync)]
    pub fn reject(&self, transfer_id: String) -> Result<()> {
        Ok(self.node.reject(&transfer_id)?)
    }

    #[frb(sync)]
    pub fn confirm_sas(&self, transfer_id: String, codes_match: bool) -> Result<()> {
        Ok(self.node.confirm_sas(&transfer_id, codes_match)?)
    }

    #[frb(sync)]
    pub fn pause(&self, transfer_id: String) -> Result<()> {
        Ok(self.node.pause(&transfer_id)?)
    }

    #[frb(sync)]
    pub fn resume(&self, transfer_id: String) -> Result<()> {
        Ok(self.node.resume(&transfer_id)?)
    }

    #[frb(sync)]
    pub fn retry(&self, transfer_id: String) -> Result<()> {
        let _guard = runtime()?.enter();
        Ok(self.node.retry(&transfer_id)?)
    }

    /// Ends the transfer at once. Partial files are removed in the background.
    #[frb(sync)]
    pub fn cancel(&self, transfer_id: String) -> Result<()> {
        let _guard = runtime()?.enter();
        Ok(self.node.cancel(&transfer_id)?)
    }

    /// Removes an ended transfer from the list.
    #[frb(sync)]
    pub fn forget(&self, transfer_id: String) -> Result<()> {
        Ok(self.node.forget(&transfer_id)?)
    }

    #[frb(sync)]
    pub fn transfer_files(&self, transfer_id: String, limit: u32) -> Result<Vec<FileView>> {
        let files = self.node.transfer_files(&transfer_id, limit)?;
        Ok(files.into_iter().map(Into::into).collect())
    }

    /// Accepts transfers from the other device without asking from now on.
    pub async fn trust_peer(&self, transfer_id: String) -> Result<()> {
        self.with(|node| async move { Ok(node.trust_peer(&transfer_id).await?) })
            .await
    }

    pub async fn untrust_peer(&self, device_id: String) -> Result<()> {
        self.with(|node| async move {
            node.untrust_peer(&device_id).await?;
            Ok(())
        })
        .await
    }

    pub async fn trusted_devices(&self) -> Result<Vec<Device>> {
        self.with(|node| async move {
            let peers = node.trusted_peers().await?.into_iter();
            Ok(peers
                .map(|peer| Device {
                    id: peer.device_id.to_string(),
                    name: peer.name,
                })
                .collect())
        })
        .await
    }

    #[frb(sync)]
    pub fn memory(&self) -> MemoryView {
        self.node.memory_stats().into()
    }

    /// Checks network, relay and disk. Takes up to about ten seconds.
    pub async fn doctor(&self) -> Result<DoctorView> {
        self.with(|node| async move { Ok(node.doctor().await.into()) })
            .await
    }

    /// Saves checkpoints and closes all connections.
    pub async fn shutdown(&self) -> Result<()> {
        self.with(|node| async move {
            node.shutdown().await;
            Ok(())
        })
        .await
    }
}
