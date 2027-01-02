use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant},
};

use starlink_discovery::{
    CodeKind, Discovery, DiscoveryEvent, DiscoveryOptions, NearbyPeer, PairingCode, Rendezvous,
    Ticket,
    nic::{describe, is_private_address, second_internet},
    steady_wifi,
};
use starlink_protocol::{
    BlockBitSet, ControlFrame, DeviceId, DeviceIdentity, Digest, Intent, TransferId,
    control::{AccessToken, BondNetwork, MAX_DIAL_ADDRS, MAX_QUIC_ADDRS, Networks},
    derive_sas,
};
use starlink_storage::{
    CheckpointStore, IoPool, PayloadSource, SlabPool, SlabPoolStats, SourceSet, StorageError,
    TrustedPeer, WriteSpeed,
};
use starlink_transport::{
    AuthenticatedSession, ExtraNetwork, MAX_LANES, PathInfo, PeerAddr, PreciseTimers, RouterConfig,
    TransportError, TransportKind, TransportMode, TransportRouter,
};
use tokio::sync::{Notify, broadcast, mpsc, oneshot, watch};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    CodeReach, CoreError, Direction, DoctorReport, FoundCode, InboxInfo, NearbyDevice, NodeConfig,
    NodeEvent, PeerTarget, ShareInfo, TelemetryEvent, TransferError, TransferFile,
    TransferSnapshot, TransferState,
    codes::{self, Found, Shown},
    compress::Compressor,
    doctor,
    link::Link,
    receive,
    send::{self, SendState},
    telemetry::{self, MOBILE_DATA, SECOND_INTERNET, USB_CABLE},
    transfer::{Joining, Question, Route, SessionEnd, Transfer, Work, lock},
};

/// Size of [`StarlinkNode::speed_test`].
pub const SPEED_TEST_BYTES: u64 = 256 * 1024 * 1024;
const EVENT_BACKLOG: usize = 1024;
/// How long a new connection may take to say what it wants.
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the other device may take to connect back to us.
const REVERSE_TIMEOUT: Duration = Duration::from_millis(2500);
/// How long to wait for a nearby device to show up in mDNS.
const NEARBY_WAIT: Duration = Duration::from_secs(5);
const FIRST_CONNECT_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_millis(200);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(2);
/// Pause between attempts to move a running transfer to a faster route.
const FASTER_RETRY_DELAY: Duration = Duration::from_secs(2);
const MAX_FASTER_RETRY_DELAY: Duration = Duration::from_secs(20);
/// How soon, and then how often, to look for a second network.
const BOND_FIRST_LOOK: Duration = Duration::from_millis(50);
const CABLE_LOOK: Duration = Duration::from_secs(2);
const BOND_LOOK: Duration = Duration::from_secs(1);
/// How often to look for a second way into the internet.
const INTERNET_LOOK: Duration = Duration::from_secs(5);
/// How long the side that was dialed waits before it tries a second network.
const HEAD_START: Duration = Duration::from_millis(2500);
/// How often to check whether a cable or a network came or went.
const NETWORK_CHECK: Duration = Duration::from_secs(2);
/// How often a second network looks whether the transfer is ready for it.
const EXTRA_LOOK: Duration = Duration::from_millis(200);
/// Strangers waiting for a decision at the same time.
const MAX_UNCONFIRMED: usize = 8;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

/// Shared state of a node.
pub(crate) struct Inner {
    pub config: NodeConfig,
    pub store: Arc<CheckpointStore>,
    pub pool: SlabPool,
    pub io: IoPool,
    pub compressor: Compressor,
    pub shutdown: CancellationToken,
    pub telemetry: broadcast::Sender<TelemetryEvent>,
    pub identity: Arc<DeviceIdentity>,
    pub router: TransportRouter,
    settings: Mutex<Settings>,
    pub discovery: Option<Discovery>,
    pub rendezvous: Option<Rendezvous>,
    pub events: broadcast::Sender<NodeEvent>,
    transfers: Mutex<HashMap<String, Arc<Transfer>>>,
    pub shares: Mutex<Shares>,
    pub tasks: TaskTracker,
    /// A transfer was added.
    started: Notify,
    /// Where this device can be reached.
    pub networks: watch::Sender<Networks>,
    /// A network to use next to the default one, such as mobile data.
    extra: watch::Sender<Option<ExtraNetwork>>,
    /// Whether to look for [`Self::extra`] among the adapters.
    bond_internet: watch::Sender<bool>,
    #[cfg(feature = "fault-injection")]
    corrupted: std::sync::atomic::AtomicBool,
    #[cfg(feature = "fault-injection")]
    stalled: std::sync::atomic::AtomicBool,
}

/// What the user may change while the node runs.
struct Settings {
    mode: TransportMode,
    bonding: bool,
    download_dir: PathBuf,
}

/// Secrets this device handed out, and codes that it looked up.
#[derive(Default)]
pub(crate) struct Shares {
    /// Tickets of our own `share` calls, by transfer.
    pull_tokens: HashMap<[u8; 16], String>,
    /// Codes on this screen, oldest first.
    pub shown: Vec<Shown>,
    /// Devices behind codes that were entered here.
    pub found: HashMap<PairingCode, Found>,
    /// Tickets that allow others to send to us.
    pub push_tokens: HashSet<[u8; 16]>,
    /// Connections that we asked a device to open towards us.
    reverse: HashMap<[u8; 16], (DeviceId, oneshot::Sender<Link>)>,
}

/// One Starlink device. Dropping it stops everything; unfinished transfers can
/// be resumed later.
pub struct StarlinkNode {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for StarlinkNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "StarlinkNode({:?})", self.inner.identity.id())
    }
}

impl Drop for StarlinkNode {
    fn drop(&mut self) {
        self.inner.shutdown.cancel();
    }
}

impl StarlinkNode {
    /// Opens the state directory, sweeps stale checkpoints and goes online.
    pub async fn start(config: NodeConfig) -> Result<Self, CoreError> {
        let io = IoPool::new(config.profile.io_threads());
        let state_dir = config.state_dir.clone();
        let ttl = Duration::from_secs(u64::from(config.checkpoint_ttl_hours) * 3600);
        let (store, identity) = io
            .run(move || {
                let store = CheckpointStore::open(&state_dir)?;
                let report = store.sweep(ttl)?;
                if report.removed_transfers > 0 {
                    tracing::info!(count = report.removed_transfers, "removed stale transfers");
                }
                let identity = store.identity()?;
                Ok::<_, StorageError>((store, identity))
            })
            .await?;
        let identity = Arc::new(identity);
        let router_config = RouterConfig {
            device_name: config.device_name.clone(),
            mode: config.mode,
            lan_port: config.lan_port,
            relays: config.relays.clone(),
            quic_windows: config.profile.quic_windows(),
            advertise_loopback: config.advertise_loopback,
        };
        let (router, incoming) = TransportRouter::bind(identity.clone(), router_config).await?;
        let discovery = if config.discovery {
            // Some networks and platforms forbid multicast; tickets still work.
            let options = DiscoveryOptions {
                mdns: config.mdns,
                beacon_port: config.beacon_port,
                loopback: config.advertise_loopback,
            };
            Discovery::start(identity.id(), options)
                .inspect_err(|error| tracing::warn!(%error, "nearby discovery unavailable"))
                .ok()
        } else {
            None
        };
        let inner = Arc::new(Inner {
            pool: SlabPool::new(config.profile.memory()),
            store: Arc::new(store),
            io,
            compressor: Compressor::default(),
            shutdown: CancellationToken::new(),
            settings: Mutex::new(Settings {
                mode: config.mode,
                bonding: config.bonding,
                download_dir: config.download_dir.clone(),
            }),
            telemetry: broadcast::Sender::new(EVENT_BACKLOG),
            identity,
            router,
            rendezvous: codes::rendezvous(&config),
            discovery,
            events: broadcast::Sender::new(EVENT_BACKLOG),
            transfers: Mutex::default(),
            shares: Mutex::default(),
            tasks: TaskTracker::new(),
            started: Notify::new(),
            networks: watch::Sender::default(),
            extra: watch::Sender::default(),
            bond_internet: watch::Sender::default(),
            #[cfg(feature = "fault-injection")]
            corrupted: std::sync::atomic::AtomicBool::new(false),
            #[cfg(feature = "fault-injection")]
            stalled: std::sync::atomic::AtomicBool::new(false),
            config,
        });
        inner.advertise();
        inner.networks.send_replace(Networks {
            lan: inner.own_lan(),
            ..Networks::default()
        });
        inner.tasks.spawn(watch_networks(inner.clone()));
        inner.tasks.spawn(telemetry::run(inner.clone()));
        let watched = inner.clone();
        inner.tasks.spawn(async move {
            tokio::select! {
                () = watched.shutdown.cancelled() => {}
                () = watched.watch_internet() => {}
            }
        });
        inner.tasks.spawn(accept_loop(inner.clone(), incoming));
        if let Some(discovery) = &inner.discovery {
            inner
                .tasks
                .spawn(forward_discovery(inner.clone(), discovery.subscribe()));
        }
        Ok(Self { inner })
    }

    /// Public key of this device, in hex.
    pub fn device_id(&self) -> String {
        self.inner.identity.id().to_string()
    }

    /// Port of the LAN listener, if that engine is enabled.
    pub fn lan_port(&self) -> Option<u16> {
        self.inner.router.lan_port()
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<NodeEvent> {
        self.inner.events.subscribe()
    }

    /// One event per active transfer every 250 ms.
    pub fn subscribe_telemetry(&self) -> broadcast::Receiver<TelemetryEvent> {
        self.inner.telemetry.subscribe()
    }

    /// Transport for transfers started from now on. The engines that run were
    /// fixed by [`NodeConfig::mode`]; start with `Auto` to be able to switch.
    pub fn set_mode(&self, mode: TransportMode) {
        lock(&self.inner.settings).mode = mode;
    }

    pub fn mode(&self) -> TransportMode {
        self.inner.mode()
    }

    /// Whether several local networks, such as Wi-Fi and a cable, may carry a
    /// transfer together. Counts for connections made from now on.
    pub fn set_bonding(&self, wanted: bool) {
        lock(&self.inner.settings).bonding = wanted;
    }

    /// A network to use next to the default one for transfers across the
    /// internet, such as mobile data next to Wi-Fi. `None` ends that.
    pub fn set_extra_network(&self, network: Option<ExtraNetwork>) {
        self.inner.set_extra(network);
    }

    /// Uses a second way into the internet next to the default one, such as a
    /// tethered phone next to Wi-Fi, whenever this computer has one.
    pub fn bond_internet(&self, wanted: bool) {
        self.inner.bond_internet.send_replace(wanted);
    }

    /// Folder for transfers accepted from now on.
    pub fn set_download_dir(&self, dir: impl Into<PathBuf>) {
        lock(&self.inner.settings).download_dir = dir.into();
    }

    pub fn download_dir(&self) -> PathBuf {
        self.inner.download_dir()
    }

    /// Writes `mebibytes` into the save folder and removes them again.
    pub async fn measure_disk(&self, mebibytes: u32) -> Result<WriteSpeed, CoreError> {
        let dir = self.inner.download_dir();
        let speed = self
            .inner
            .io
            .run(move || starlink_storage::direct::measure(&dir, mebibytes))
            .await;
        speed.map_err(CoreError::from)
    }

    /// Checks network, relay and disk. Takes up to about ten seconds.
    pub async fn doctor(&self) -> DoctorReport {
        doctor::examine(&self.inner).await
    }

    pub fn memory_stats(&self) -> SlabPoolStats {
        self.inner.pool.stats()
    }

    pub fn nearby_devices(&self) -> Vec<NearbyDevice> {
        self.inner
            .discovery
            .as_ref()
            .map(|discovery| discovery.peers().iter().map(nearby).collect())
            .unwrap_or_default()
    }

    /// A ticket that lets its holder send files to this device.
    pub async fn receive_ticket(&self) -> Result<String, CoreError> {
        let token = Ticket::new_token()?;
        lock(&self.inner.shares).push_tokens.insert(token);
        Ok(self.inner.ticket(token).await.to_string())
    }

    /// Offers `sources` to whoever presents the returned ticket or code. The
    /// first device to do so becomes the only receiver.
    pub async fn share(&self, sources: Vec<PayloadSource>) -> Result<ShareInfo, CoreError> {
        let work = self.inner.scan(sources).await?;
        let token = Ticket::new_token()?;
        let transfer = self.inner.register(
            TransferId::random()?.to_string(),
            Direction::Send,
            Route::Listen,
            None,
            work,
        );
        transfer.advance(TransferState::Pairing)?;
        lock(&self.inner.shares)
            .pull_tokens
            .insert(token, transfer.id.clone());
        // Nearby devices find the code from here on, whatever the internet does.
        let code = self.inner.show_code(Some(transfer.id.clone()))?;
        self.inner.spawn_drive(transfer.clone(), None);
        Ok(ShareInfo {
            transfer_id: transfer.id.clone(),
            ticket: self.inner.ticket(token).await.to_string(),
            code: code.map(|code| code.to_string()),
        })
    }

    /// Puts `sources` in place of what a share offers, as long as nobody took
    /// it. Its ticket and its code stay the same. Returns the new transfer id.
    pub async fn replace_share(
        &self,
        transfer_id: &str,
        sources: Vec<PayloadSource>,
    ) -> Result<String, CoreError> {
        let old = self.inner.transfer(transfer_id)?;
        let is_free = || {
            old.state() == TransferState::Pairing
                && old.peer_id().is_none()
                && !old.snapshot().awaiting_sas
        };
        let taken = CoreError::NotApplicable("changing a share that is in use");
        if !is_free() {
            return Err(taken);
        }
        let work = self.inner.scan(sources).await?;
        let transfer = self.inner.register(
            TransferId::random()?.to_string(),
            Direction::Send,
            Route::Listen,
            None,
            work,
        );
        transfer.advance(TransferState::Pairing)?;
        {
            let mut shares = lock(&self.inner.shares);
            // Somebody may have come while the files were looked at.
            if !is_free() {
                drop(shares);
                lock(&self.inner.transfers).remove(&transfer.id);
                return Err(taken);
            }
            for id in shares.pull_tokens.values_mut() {
                if id == transfer_id {
                    id.clone_from(&transfer.id);
                }
            }
            for shown in &mut shares.shown {
                if shown.transfer.as_deref() == Some(transfer_id) {
                    shown.transfer = Some(transfer.id.clone());
                }
            }
        }
        self.inner.spawn_drive(transfer.clone(), None);
        self.cancel(transfer_id)?;
        self.forget(transfer_id)?;
        Ok(transfer.id.clone())
    }

    /// Lets others send files here. Shows one code until
    /// [`close_inbox`](Self::close_inbox); every sender still has to compare
    /// the 4-digit code, and is not asked about again after that.
    pub async fn open_inbox(&self) -> Result<InboxInfo, CoreError> {
        self.inner.inbox_info().await
    }

    /// Stops showing the code of [`open_inbox`](Self::open_inbox). Running
    /// transfers are not affected.
    pub fn close_inbox(&self) {
        self.inner.hide_codes(|shown| shown.transfer.is_none());
    }

    /// From where a code of this device can be found right now.
    pub fn code_reach(&self, code: &str) -> Option<CodeReach> {
        let code: PairingCode = code.parse().ok()?;
        let shares = lock(&self.inner.shares);
        let shown = shares.shown.iter().find(|shown| shown.code == code);
        shown.map(|shown| shown.reach)
    }

    /// Finds the device that shows `code` and what the code is for, without
    /// connecting. Later calls with the same code are instant, so people may
    /// choose files in between.
    pub async fn find_code(&self, code: &str) -> Result<FoundCode, CoreError> {
        let code: PairingCode = code.parse()?;
        Ok(self.inner.find_code(&code).await?.describe(&code))
    }

    /// Connects to `target` and offers `sources`. Returns the transfer id.
    pub async fn send(
        &self,
        sources: Vec<PayloadSource>,
        target: PeerTarget,
    ) -> Result<String, CoreError> {
        let (peer, credential) = self.inner.resolve(&target, CodeKind::Inbox).await?;
        let device_id = peer
            .device_id
            .ok_or_else(|| CoreError::PeerNotFound(format!("{target:?}")))?;
        let work = self.inner.scan(sources).await?;
        let Work::Send(state) = &work else {
            return Err(CoreError::NotApplicable("sending"));
        };
        let wire_id = self.inner.wire_id(state.fingerprint, device_id).await?;
        let token = match credential {
            Credential::Ticket(token) => Some(AccessToken::Ticket(token)),
            Credential::Code(code) => Some(AccessToken::Code(code.to_string())),
            Credential::None => None,
        };
        let transfer = self.inner.register(
            TransferId::random()?.to_string(),
            Direction::Send,
            Route::Dial {
                peer,
                mode: self.inner.mode(),
                lanes: self.inner.lanes(),
                verified: matches!(token, Some(AccessToken::Ticket(_))),
                intent: Intent::Push {
                    transfer_id: wire_id,
                    token,
                },
            },
            Some(wire_id),
            work,
        );
        transfer.advance(TransferState::Connecting)?;
        self.inner.spawn_drive(transfer.clone(), None);
        Ok(transfer.id.clone())
    }

    /// Sends 256 MiB that exist in memory only, to find out how fast the
    /// connection is without either disk. Returns the transfer id.
    pub async fn speed_test(&self, target: PeerTarget) -> Result<String, CoreError> {
        let bytes = SPEED_TEST_BYTES;
        self.send(vec![PayloadSource::SpeedTest { bytes }], target)
            .await
    }

    /// Connects to a sharing device and receives its files. Returns the
    /// transfer id.
    pub async fn receive_from(&self, target: PeerTarget) -> Result<String, CoreError> {
        let (peer, credential) = self.inner.resolve(&target, CodeKind::Share).await?;
        let (token, verified) = match credential {
            Credential::Ticket(token) => (AccessToken::Ticket(token), true),
            Credential::Code(code) => (AccessToken::Code(code.to_string()), false),
            Credential::None => return Err(CoreError::NotApplicable("receiving without a code")),
        };
        let transfer = self.inner.register(
            TransferId::random()?.to_string(),
            Direction::Receive,
            Route::Dial {
                peer,
                mode: self.inner.mode(),
                lanes: self.inner.lanes(),
                verified,
                intent: Intent::Pull { token },
            },
            None,
            Work::Receive(None),
        );
        transfer.advance(TransferState::Connecting)?;
        self.inner.spawn_drive(transfer.clone(), None);
        Ok(transfer.id.clone())
    }

    /// Accepts an offer announced by [`NodeEvent::OfferReceived`].
    pub fn accept(&self, transfer_id: &str) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        transfer.offer_decision.send_replace(Some(true));
        Ok(())
    }

    /// Declines an offer.
    pub fn reject(&self, transfer_id: &str) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        transfer.offer_decision.send_replace(Some(false));
        Ok(())
    }

    /// Reports whether both screens showed the same 4-digit code.
    pub fn confirm_sas(&self, transfer_id: &str, codes_match: bool) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        transfer.sas_decision.send_replace(Some(codes_match));
        Ok(())
    }

    /// Stops sending new blocks at once, on both devices.
    pub fn pause(&self, transfer_id: &str) -> Result<(), CoreError> {
        self.inner.transfer(transfer_id)?.set_paused(true)
    }

    /// Continues a paused transfer, whichever side paused it.
    pub fn resume(&self, transfer_id: &str) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        if transfer.state() != TransferState::Paused {
            return Err(CoreError::NotApplicable("resuming"));
        }
        transfer.set_paused(false)
    }

    /// Reconnects a failed or reconnecting transfer now and continues with the
    /// missing blocks.
    pub fn retry(&self, transfer_id: &str) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        match transfer.state() {
            TransferState::Reconnecting => transfer.retry_now.notify_one(),
            TransferState::Failed(error) if error.is_retryable() => {
                transfer.advance(TransferState::Reconnecting)?;
                self.inner.spawn_drive(transfer, None);
            }
            _ => return Err(CoreError::NotApplicable("retrying")),
        }
        Ok(())
    }

    /// Cancels immediately. Telling the peer and deleting partial files happens
    /// in the background.
    pub fn cancel(&self, transfer_id: &str) -> Result<(), CoreError> {
        let transfer = self.inner.transfer(transfer_id)?;
        let had_failed = matches!(transfer.state(), TransferState::Failed(_));
        transfer.advance(TransferState::Cancelled)?;
        transfer.cancel.cancel();
        if had_failed {
            // No task is driving a failed transfer, so clean up from here.
            let inner = self.inner.clone();
            self.inner.tasks.spawn(async move {
                inner.wrap_up(&transfer, &SessionEnd::Cancelled).await;
            });
        }
        Ok(())
    }

    pub fn snapshot(&self, transfer_id: &str) -> Result<TransferSnapshot, CoreError> {
        Ok(self.inner.transfer(transfer_id)?.snapshot())
    }

    pub fn transfers(&self) -> Vec<TransferSnapshot> {
        let all = self.inner.all_transfers();
        all.iter().map(|transfer| transfer.snapshot()).collect()
    }

    /// The first `limit` files of a transfer.
    pub fn transfer_files(
        &self,
        transfer_id: &str,
        limit: u32,
    ) -> Result<Vec<TransferFile>, CoreError> {
        Ok(self.inner.transfer(transfer_id)?.files(limit as usize))
    }

    /// Removes an ended transfer from the list.
    pub fn forget(&self, transfer_id: &str) -> Result<(), CoreError> {
        if !self.inner.transfer(transfer_id)?.state().is_terminal() {
            return Err(CoreError::NotApplicable("removing an active transfer"));
        }
        lock(&self.inner.transfers).remove(transfer_id);
        Ok(())
    }

    /// Checkpoints on disk that a returning peer can resume.
    pub async fn resumable_transfers(&self) -> Result<Vec<String>, CoreError> {
        let store = self.inner.store.clone();
        let ids = self.inner.io.run(move || store.incoming_ids()).await?;
        Ok(ids.iter().map(ToString::to_string).collect())
    }

    /// Recognizes the peer of a transfer from now on, without comparing codes.
    pub async fn trust_peer(&self, transfer_id: &str) -> Result<(), CoreError> {
        let snapshot = self.snapshot(transfer_id)?;
        let (Some(id), Some(name)) = (snapshot.peer_id, snapshot.peer_name) else {
            return Err(CoreError::NotApplicable("trusting an unknown peer"));
        };
        let peer = TrustedPeer {
            device_id: id.parse()?,
            name,
        };
        let store = self.inner.store.clone();
        Ok(self.inner.io.run(move || store.trust(&peer)).await?)
    }

    /// Devices trusted so far.
    pub async fn trusted_peers(&self) -> Result<Vec<TrustedPeer>, CoreError> {
        let store = self.inner.store.clone();
        Ok(self.inner.io.run(move || store.trusted_peers()).await?)
    }

    pub async fn untrust_peer(&self, device_id: &str) -> Result<bool, CoreError> {
        let id: DeviceId = device_id.parse()?;
        let store = self.inner.store.clone();
        Ok(self.inner.io.run(move || store.untrust(id)).await?)
    }

    /// Saves checkpoints, closes connections and waits for both.
    pub async fn shutdown(&self) {
        self.inner.shutdown.cancel();
        self.inner.tasks.close();
        if tokio::time::timeout(SHUTDOWN_GRACE, self.inner.tasks.wait())
            .await
            .is_err()
        {
            tracing::warn!("some tasks did not stop in time");
        }
        self.inner.router.shutdown().await;
    }
}

enum Credential {
    Ticket([u8; 16]),
    Code(PairingCode),
    None,
}

pub(crate) fn ticket_addr(ticket: Ticket) -> PeerAddr {
    PeerAddr {
        device_id: Some(ticket.endpoint_id),
        lan_addrs: ticket.lan_addrs,
        quic_addrs: ticket.quic_addrs,
        relay_url: ticket.relay_url,
    }
}

pub(crate) fn peer_addr(peer: &NearbyPeer) -> PeerAddr {
    PeerAddr {
        device_id: Some(peer.device_id),
        lan_addrs: peer.lan_addrs.clone(),
        quic_addrs: peer.quic_addrs.clone(),
        relay_url: None,
    }
}

fn nearby(peer: &NearbyPeer) -> NearbyDevice {
    let addresses = peer.lan_addrs.iter().chain(&peer.quic_addrs);
    NearbyDevice {
        device_id: peer.device_id.to_string(),
        name: peer.name.clone(),
        addresses: addresses.map(SocketAddr::to_string).collect(),
        protocol_version: peer.protocol_version,
    }
}

impl Inner {
    pub fn mode(&self) -> TransportMode {
        lock(&self.settings).mode
    }

    pub fn download_dir(&self) -> PathBuf {
        lock(&self.settings).download_dir.clone()
    }

    pub fn nearby_count(&self) -> u32 {
        self.discovery
            .as_ref()
            .map_or(0, |discovery| discovery.peers().len() as u32)
    }

    pub fn lanes(&self) -> usize {
        (self.config.lanes as usize).clamp(1, MAX_LANES)
    }

    #[cfg(feature = "fault-injection")]
    pub fn maybe_corrupt(&self, index: u32, payload: &mut [u8]) {
        if self.config.corrupt_block_once == Some(index)
            && !self.corrupted.swap(true, Ordering::Relaxed)
            && let Some(byte) = payload.get_mut(1234)
        {
            *byte ^= 0b0000_1000;
        }
    }

    #[cfg(feature = "fault-injection")]
    pub async fn maybe_stall(&self, index: u32) {
        if self.config.stall_block_once == Some(index)
            && !self.stalled.swap(true, Ordering::Relaxed)
        {
            tokio::time::sleep(Duration::from_secs(8)).await;
        }
    }

    pub fn all_transfers(&self) -> Vec<Arc<Transfer>> {
        lock(&self.transfers).values().cloned().collect()
    }

    pub fn transfer(&self, id: &str) -> Result<Arc<Transfer>, CoreError> {
        lock(&self.transfers)
            .get(id)
            .cloned()
            .ok_or_else(|| CoreError::UnknownTransfer(id.to_owned()))
    }

    fn register(
        &self,
        id: String,
        direction: Direction,
        route: Route,
        wire_id: Option<TransferId>,
        work: Work,
    ) -> Arc<Transfer> {
        let manifest = match &work {
            Work::Send(state) => Some(state.source.manifest().clone()),
            Work::Receive(_) => None,
        };
        let sizes = match &work {
            Work::Send(state) => Some((
                state.plan.total_bytes(),
                state.plan.total_blocks(),
                state.source.manifest().files.len() as u32,
            )),
            Work::Receive(_) => None,
        };
        let transfer = Transfer::new(
            id.clone(),
            direction,
            route,
            wire_id,
            work,
            self.events.clone(),
        );
        if let Some(manifest) = manifest {
            transfer.set_manifest(manifest);
        }
        if let Some((bytes, blocks, files)) = sizes {
            transfer.stats.total_bytes.store(bytes, Ordering::Relaxed);
            transfer.stats.total_blocks.store(blocks, Ordering::Relaxed);
            transfer.stats.file_count.store(files, Ordering::Relaxed);
        }
        lock(&self.transfers).insert(id, transfer.clone());
        self.started.notify_one();
        transfer
    }

    async fn scan(&self, sources: Vec<PayloadSource>) -> Result<Work, CoreError> {
        let block_size = self.config.profile.memory().block_size();
        let state = self
            .io
            .run(move || {
                let source = SourceSet::scan(&sources)?;
                let fingerprint = source.fingerprint()?;
                Ok::<_, StorageError>(SendState::new(source, fingerprint, block_size)?)
            })
            .await?;
        Ok(Work::Send(state))
    }

    pub async fn ticket(&self, session_token: [u8; 16]) -> Ticket {
        let (quic_addrs, relay_url) = self.router.quic_route().await;
        Ticket {
            endpoint_id: self.identity.id(),
            lan_addrs: self.router.lan_addrs(),
            quic_addrs,
            relay_url,
            session_token,
        }
    }

    /// `wanted` is what a code must be for.
    async fn resolve(
        &self,
        target: &PeerTarget,
        wanted: CodeKind,
    ) -> Result<(PeerAddr, Credential), CoreError> {
        match target {
            PeerTarget::Ticket(text) => {
                let ticket: Ticket = text.parse()?;
                let token = ticket.session_token;
                Ok((ticket_addr(ticket), Credential::Ticket(token)))
            }
            PeerTarget::Code(text) => {
                let code: PairingCode = text.parse()?;
                let found = self.find_code(&code).await?;
                // The next attempt with this code looks for the device anew.
                lock(&self.shares).found.remove(&code);
                match found.kind {
                    kind if kind == wanted => Ok((found.addr, Credential::Code(code))),
                    CodeKind::Share => Err(CoreError::CodeIsForReceiving),
                    CodeKind::Inbox => Err(CoreError::CodeIsForSending),
                }
            }
            PeerTarget::Nearby(text) => {
                let id: DeviceId = text.parse()?;
                let peer = self
                    .find_nearby(text, |discovery| {
                        discovery
                            .peers()
                            .into_iter()
                            .find(|peer| peer.device_id == id)
                    })
                    .await?;
                Ok((peer_addr(&peer), Credential::None))
            }
        }
    }

    async fn find_nearby(
        &self,
        label: &str,
        find: impl Fn(&Discovery) -> Option<NearbyPeer>,
    ) -> Result<NearbyPeer, CoreError> {
        let discovery = self
            .discovery
            .as_ref()
            .ok_or(CoreError::DiscoveryDisabled)?;
        let mut changes = discovery.subscribe();
        let _search = discovery.search();
        let search = async {
            loop {
                if let Some(peer) = find(discovery) {
                    return Some(peer);
                }
                if let Err(broadcast::error::RecvError::Closed) = changes.recv().await {
                    return None;
                }
            }
        };
        tokio::time::timeout(NEARBY_WAIT, search)
            .await
            .ok()
            .flatten()
            .ok_or_else(|| CoreError::PeerNotFound(label.to_owned()))
    }

    /// Wire id for sending this content to this peer: stable while unfinished,
    /// so that the receiver finds its checkpoint even after we restart.
    async fn wire_id(&self, fingerprint: Digest, peer: DeviceId) -> Result<TransferId, CoreError> {
        // Only a failed transfer may be picked up again. The same content sent
        // twice at once, or again after a cancel, is a transfer of its own.
        let taken: Vec<TransferId> = self
            .all_transfers()
            .iter()
            .filter(|other| {
                other.direction == Direction::Send
                    && !matches!(other.state(), TransferState::Failed(_))
            })
            .filter_map(|other| *lock(&other.wire_id))
            .collect();
        let store = self.store.clone();
        let id = self
            .io
            .run(move || store.outgoing_id(outgoing_key(fingerprint, peer), &taken))
            .await?;
        Ok(id)
    }

    fn by_wire_id(&self, id: TransferId, direction: Direction) -> Option<Arc<Transfer>> {
        self.all_transfers().into_iter().find(|transfer| {
            transfer.direction == direction && *lock(&transfer.wire_id) == Some(id)
        })
    }

    fn spawn_drive(self: &Arc<Self>, transfer: Arc<Transfer>, link: Option<Link>) {
        self.tasks.spawn(drive(self.clone(), transfer, link));
    }

    /// Settles local state after the last connection of a transfer.
    async fn wrap_up(self: &Arc<Self>, transfer: &Transfer, end: &SessionEnd) {
        let mut work = transfer.work.lock().await;
        let wire_id = *lock(&transfer.wire_id);
        let discard = match end {
            SessionEnd::Cancelled | SessionEnd::PeerCancelled => true,
            SessionEnd::Failed(error) => !error.is_retryable(),
            SessionEnd::Completed | SessionEnd::Lost(_) | SessionEnd::Shutdown => false,
        };
        match &mut *work {
            Work::Receive(slot) => {
                if let Some(state) = slot {
                    if discard {
                        state.settle().await;
                        state.discard(self).await;
                    } else if !matches!(end, SessionEnd::Completed) {
                        state.flush(self).await;
                    }
                }
                if discard || matches!(end, SessionEnd::Completed) {
                    *slot = None;
                }
            }
            Work::Send(state) => {
                if (discard || matches!(end, SessionEnd::Completed))
                    && let Some(peer) = transfer.peer_id()
                    && let Some(id) = wire_id
                {
                    let (store, key) = (self.store.clone(), outgoing_key(state.fingerprint, peer));
                    if let Err(error) = self.io.run(move || store.remove_outgoing(key, id)).await {
                        tracing::warn!(%error, "cannot forget the outgoing id");
                    }
                }
            }
        }
        if discard || matches!(end, SessionEnd::Completed) {
            lock(&self.shares)
                .pull_tokens
                .retain(|_, id| *id != transfer.id);
            self.hide_codes(|shown| shown.transfer.as_ref() == Some(&transfer.id));
        }
    }

    pub async fn is_trusted(&self, peer: DeviceId, wire_id: Option<TransferId>) -> bool {
        let store = self.store.clone();
        self.io
            .run(move || {
                if store.is_trusted(peer)? {
                    return Ok(true);
                }
                // The user already approved this very transfer from this peer.
                let checkpoint = match wire_id {
                    Some(id) => store.load_incoming(id)?,
                    None => None,
                };
                Ok::<_, StorageError>(checkpoint.is_some_and(|known| known.record.peer_id == peer))
            })
            .await
            .unwrap_or(false)
    }

    /// Makes sure we talk to the intended person before revealing file names.
    async fn authorize(&self, transfer: &Transfer, link: &mut Link) -> Result<(), SessionEnd> {
        let peer = link.peer.clone();
        if let Some(bound) = transfer.peer_id() {
            return if bound == peer.device_id {
                Ok(())
            } else {
                Err(TransferError::Unreachable("a different device answered".into()).into())
            };
        }
        let wire_id = match transfer.direction {
            Direction::Receive => *lock(&transfer.wire_id),
            Direction::Send => None,
        };
        if link.verified || self.is_trusted(peer.device_id, wire_id).await {
            transfer.bind_peer(&peer);
            return Ok(());
        }
        let own = self.identity.id();
        let (sender, receiver) = match transfer.direction {
            Direction::Send => (own, peer.device_id),
            Direction::Receive => (peer.device_id, own),
        };
        let automatic = self.config.auto_confirm_sas;
        let code = derive_sas(&peer.transcript, &sender, &receiver);
        transfer.set_sas_code(&code);
        if !automatic {
            transfer.set_question(Some(Question::DoCodesMatch));
        }
        transfer.emit(NodeEvent::SasChallenge {
            transfer_id: transfer.id.clone(),
            peer_id: peer.device_id.to_string(),
            peer_name: peer.device_name.clone(),
            code,
            needs_confirmation: !automatic,
        });
        if !automatic {
            transfer.advance(TransferState::Pairing)?;
            let mut decision = transfer.sas_decision.subscribe();
            let confirmed = link
                .wait_for(async { decision.wait_for(Option::is_some).await.map(|value| *value) })
                .await?;
            transfer.set_question(None);
            match confirmed {
                None => return Err(SessionEnd::PeerCancelled),
                Some(Ok(Some(true))) => {}
                Some(_) => return Err(TransferError::VerificationFailed.into()),
            }
        }
        transfer.bind_peer(&peer);
        Ok(())
    }

    /// One connection, from authorization to its end.
    async fn session(
        self: &Arc<Self>,
        transfer: &Arc<Transfer>,
        work: &mut Work,
        link: &mut Link,
    ) -> SessionEnd {
        let prepared = async {
            if matches!(
                transfer.state(),
                TransferState::Idle | TransferState::Pairing
            ) {
                transfer.advance(TransferState::Connecting)?;
            }
            self.authorize(transfer, link).await?;
            if transfer.state() != TransferState::Reconnecting {
                transfer.advance(TransferState::Ready)?;
            }
            Ok::<_, SessionEnd>(())
        };
        if let Err(end) = prepared.await {
            return end;
        }
        // Until this connection ends.
        let _steady = tokio::task::spawn_blocking(steady_wifi).await;
        match work {
            Work::Receive(slot) => receive::run(self, transfer, slot, link).await,
            Work::Send(state) => {
                let known = *lock(&transfer.wire_id);
                let wire_id = match known {
                    Some(id) => id,
                    None => match self.wire_id(state.fingerprint, link.peer.device_id).await {
                        Ok(id) => *lock(&transfer.wire_id).insert(id),
                        Err(error) => return error.into(),
                    },
                };
                send::run(self, transfer, state, wire_id, link).await
            }
        }
    }

    /// Gets a connection for `transfer`: dials, or waits for the peer to.
    async fn obtain_link(
        &self,
        transfer: &Transfer,
        inbound: &mut mpsc::Receiver<Link>,
        deadline: Option<Instant>,
        reason: &str,
    ) -> Result<Link, TransferError> {
        let expired = || TransferError::ConnectionLost(reason.to_owned());
        let Route::Dial {
            peer,
            mode,
            lanes,
            intent,
            verified,
        } = &transfer.route
        else {
            let link = match deadline {
                Some(deadline) => tokio::time::timeout_at(deadline.into(), inbound.recv())
                    .await
                    .map_err(|_| expired())?,
                None => inbound.recv().await,
            };
            return link.ok_or_else(expired);
        };
        let mut attempt = 0;
        let mut delay = RETRY_DELAY;
        loop {
            attempt += 1;
            let addr = self.refresh(peer);
            let error = match self.router.connect(&addr, *mode, *lanes).await {
                Ok(dialed) => {
                    let mut link = Link::new(dialed.session);
                    if dialed.lan_blocked {
                        link = self.ask_to_dial(link).await;
                    }
                    link.verified = *verified;
                    match link.send(ControlFrame::Open(intent.clone())).await {
                        Ok(()) => return Ok(link),
                        Err(lost) => lost.0,
                    }
                }
                Err(error) => error.to_string(),
            };
            tracing::debug!(attempt, %error, "connection attempt failed");
            match deadline {
                None if attempt >= FIRST_CONNECT_ATTEMPTS => {
                    return Err(TransferError::Unreachable(error));
                }
                Some(deadline) if Instant::now() + delay >= deadline => {
                    return Err(TransferError::ConnectionLost(error));
                }
                _ => {}
            }
            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                () = transfer.retry_now.notified() => {}
            }
            delay = (delay * 2).min(MAX_RETRY_DELAY);
        }
    }

    fn own_lan(&self) -> Vec<Vec<SocketAddr>> {
        let mut networks = self.router.lan_networks();
        networks.truncate(MAX_DIAL_ADDRS);
        networks
    }

    fn may_bond(&self) -> bool {
        lock(&self.settings).bonding
    }

    /// Adds every other network that joins both devices to a running transfer,
    /// also those that appear later, such as a cable. Never returns.
    async fn bond_networks(&self, transfer: &Transfer, device: DeviceId) {
        let dials = matches!(transfer.route, Route::Dial { .. });
        // Both sides may try, because a firewall can block one direction. The
        // one that dialed first has a head start.
        let patience = if dials { Duration::ZERO } else { HEAD_START };
        let mut seen: HashMap<SocketAddr, (Instant, Duration)> = HashMap::new();
        let mut pause = BOND_FIRST_LOOK;
        loop {
            tokio::time::sleep(pause).await;
            let networks = transfer.peer_networks().lan;
            if networks.is_empty() || transfer.state() != TransferState::Transferring {
                continue;
            }
            pause = BOND_LOOK;
            let paths = transfer.paths();
            let used: Vec<(IpAddr, IpAddr)> = paths
                .iter()
                .filter_map(|path| {
                    let remote: SocketAddr = path.info.remote.parse().ok()?;
                    Some((path.info.local?.ip(), remote.ip()))
                })
                .collect();
            let routes = self.router.spare_routes(&used, &networks);
            seen.retain(|addr, _| routes.iter().any(|(_, other)| other == addr));
            for (from, addr) in routes {
                let now = Instant::now();
                let (due, delay) = seen
                    .entry(addr)
                    .or_insert((now + patience, FASTER_RETRY_DELAY));
                if now < *due {
                    continue;
                }
                // Also after success: until it shows up among the paths.
                *due = now + *delay;
                *delay = (*delay * 2).min(MAX_FASTER_RETRY_DELAY);
                let dialed = self.router.connect_from(from, addr, device, self.lanes());
                let link = match dialed.await {
                    Ok(session) => Link::new(session),
                    Err(error) => {
                        tracing::debug!(%error, %addr, "a second network does not work");
                        continue;
                    }
                };
                join(transfer, link, BondNetwork::Lan).await;
            }
        }
    }

    /// Looks for a phone that is connected by cable without USB tethering.
    /// Never returns.
    async fn bond_cable(&self, transfer: &Transfer, device: DeviceId) {
        if cfg!(any(target_os = "android", target_os = "ios")) {
            return std::future::pending().await;
        }
        let mut delay = CABLE_LOOK;
        loop {
            tokio::time::sleep(delay).await;
            let networks = transfer.peer_networks().lan;
            let Some(port) = networks.iter().flatten().next().map(SocketAddr::port) else {
                continue;
            };
            let has_cable = transfer.paths().iter().any(|path| {
                path.network == Some(USB_CABLE)
                    || path
                        .info
                        .local
                        .is_some_and(|local| describe(local.ip()) == "USB")
            });
            if has_cable || transfer.state() != TransferState::Transferring {
                continue;
            }
            let dialed = self
                .router
                .connect_through_cable(port, device, self.lanes());
            match dialed.await {
                Ok(session) => join(transfer, Link::new(session), BondNetwork::Cable).await,
                Err(error) => tracing::debug!(%error, "no phone on a cable"),
            }
            delay = (delay * 2).min(MAX_FASTER_RETRY_DELAY);
        }
    }

    /// Carries a transfer across the internet over a second network as well,
    /// while there is one. Never returns.
    async fn bond_extra(&self, transfer: &Transfer, device: DeviceId) {
        let mut extra = self.extra.subscribe();
        loop {
            let network = extra.borrow_and_update().clone();
            let Some(network) = network else {
                if extra.changed().await.is_err() {
                    return std::future::pending().await;
                }
                continue;
            };
            tokio::select! {
                _ = extra.changed() => {}
                () = self.use_extra(network, transfer, device) => {}
            }
        }
    }

    /// Follows the adapters of a computer while [`StarlinkNode::bond_internet`]
    /// is on. Never returns.
    async fn watch_internet(&self) {
        let mut wanted = self.bond_internet.subscribe();
        loop {
            if wanted.wait_for(|wanted| *wanted).await.is_err() {
                return std::future::pending().await;
            }
            let found = tokio::task::spawn_blocking(second_internet).await;
            let network = found.ok().flatten().map(ExtraNetwork::Address);
            self.set_extra(network);
            tokio::select! {
                _ = wanted.changed() => self.set_extra(None),
                () = tokio::time::sleep(INTERNET_LOOK) => {}
            }
        }
    }

    fn set_extra(&self, network: Option<ExtraNetwork>) {
        self.extra.send_if_modified(|known| {
            let changed = *known != network;
            *known = network;
            changed
        });
    }

    async fn use_extra(&self, network: ExtraNetwork, transfer: &Transfer, device: DeviceId) {
        let is_test = matches!(network, ExtraNetwork::Adapter(_));
        let kind = match network {
            ExtraNetwork::Address(_) => BondNetwork::SecondInternet,
            _ => BondNetwork::MobileData,
        };
        let endpoint = match self.router.extra(network).await {
            Ok(endpoint) => endpoint,
            Err(error) => {
                tracing::debug!(%error, "the second network cannot be used");
                return tokio::time::sleep(MAX_FASTER_RETRY_DELAY).await;
            }
        };
        let mut delay = BOND_LOOK;
        let mut pause = EXTRA_LOOK;
        loop {
            tokio::time::sleep(pause).await;
            let paths = transfer.paths();
            let [main] = paths.as_slice() else { continue };
            // Mobile data cannot speed up what stays inside one building.
            let is_nearby = main
                .info
                .remote
                .parse()
                .is_ok_and(|addr: SocketAddr| is_private_address(&addr.ip().to_canonical()));
            let networks = transfer.peer_networks();
            if (is_nearby && !is_test)
                || (networks.quic.is_empty() && networks.relay_url.is_none())
                || transfer.state() != TransferState::Transferring
            {
                continue;
            }
            if let Err(error) = endpoint.tie() {
                tracing::debug!(%error, "the second network is gone");
                return;
            }
            let peer = PeerAddr {
                device_id: Some(device),
                lan_addrs: Vec::new(),
                quic_addrs: networks.quic,
                relay_url: networks.relay_url,
            };
            match self.router.connect_extra(&endpoint, &peer).await {
                Ok(session) => join(transfer, Link::new(session), kind).await,
                Err(error) => tracing::debug!(%error, "the second network does not work"),
            }
            pause = delay;
            delay = (delay * 2).min(MAX_FASTER_RETRY_DELAY);
        }
    }

    /// Keeps looking for the local network while a transfer runs over QUIC. A
    /// sleeping phone, a late announcement or a hotspot that was joined later
    /// must not cost the whole transfer its speed. Only the side that dials
    /// does this; the other one takes what comes.
    async fn find_faster(&self, transfer: &Transfer, device: DeviceId, path: PathInfo) -> Link {
        if path.kind == TransportKind::LanTcp {
            if self.may_bond() && self.mode() != TransportMode::QuicOnly {
                tokio::join!(
                    self.bond_networks(transfer, device),
                    self.bond_cable(transfer, device)
                );
            }
            return std::future::pending().await;
        }
        tokio::select! {
            link = self.find_lan(transfer, device) => link,
            () = self.bond_extra(transfer, device) => std::future::pending().await,
        }
    }

    async fn find_lan(&self, transfer: &Transfer, device: DeviceId) -> Link {
        let Route::Dial {
            peer,
            mode: TransportMode::Auto,
            lanes,
            intent,
            verified,
        } = &transfer.route
        else {
            return std::future::pending().await;
        };
        let mut delay = FASTER_RETRY_DELAY;
        loop {
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(MAX_FASTER_RETRY_DELAY);
            if transfer.state() != TransferState::Transferring {
                continue;
            }
            let mut known = peer.clone();
            known.device_id = Some(device);
            let mut addrs = self.refresh(&known).lan_addrs;
            for addr in transfer.peer_networks().lan.into_iter().flatten() {
                if !addrs.contains(&addr) {
                    addrs.push(addr);
                }
            }
            let session = match self.router.connect_back(device, &addrs, *lanes).await {
                Ok(session) => session,
                Err(error) => {
                    tracing::debug!(%error, "no faster way yet");
                    continue;
                }
            };
            let mut link = Link::new(session);
            link.verified = *verified;
            if link.send(ControlFrame::Open(intent.clone())).await.is_ok() {
                return link;
            }
        }
    }

    /// The peer's LAN port is blocked, typically by a firewall. Ours may not
    /// be, so the peer gets a chance to connect to us instead. Returns the
    /// better of both links.
    async fn ask_to_dial(&self, mut link: Link) -> Link {
        let mut addrs = self.router.lan_addrs();
        addrs.truncate(MAX_DIAL_ADDRS);
        let nonce = Ticket::new_token();
        if let (false, Ok(nonce)) = (addrs.is_empty(), nonce) {
            let (answer_tx, answer) = oneshot::channel();
            let expected = (link.peer.device_id, answer_tx);
            lock(&self.shares).reverse.insert(nonce, expected);
            let exchange = async {
                link.send(ControlFrame::DialMe { addrs, nonce })
                    .await
                    .ok()?;
                tokio::select! {
                    reversed = answer => reversed.ok(),
                    // `DialFailed`, or the end of the connection.
                    _ = link.recv() => None,
                }
            };
            let reversed = tokio::time::timeout(REVERSE_TIMEOUT, exchange).await;
            lock(&self.shares).reverse.remove(&nonce);
            if let Ok(Some(reversed)) = reversed {
                tracing::info!("the other device connected to us instead");
                return reversed;
            }
        }
        link.lan_blocked = true;
        link
    }

    /// Opens a QUIC connection next to the TCP one, within the local network.
    /// Both sides get it through the transfer's `joins`.
    pub fn dial_assist(self: &Arc<Self>, transfer: &Arc<Transfer>) {
        let Route::Dial { peer, .. } = &transfer.route else {
            return;
        };
        let Some(transfer_id) = *lock(&transfer.wire_id) else {
            return;
        };
        let (node, transfer, addr) = (self.clone(), transfer.clone(), self.refresh(peer));
        self.tasks.spawn(async move {
            let dial = async {
                let session = node.router.connect_nearby_quic(&addr).await?;
                let link = Link::new(session);
                let open = ControlFrame::Open(Intent::Assist { transfer_id });
                let _ = link.send(open).await;
                let _ = transfer.joins.0.try_send(Joining { link, bond: false });
                Ok::<_, TransportError>(())
            };
            tokio::select! {
                () = node.shutdown.cancelled() => {}
                () = transfer.cancel.cancelled() => {}
                result = dial => if let Err(error) = result {
                    tracing::debug!(%error, "no QUIC connection on this network");
                }
            }
        });
    }

    /// Adds addresses the peer announced since the ticket was made.
    fn refresh(&self, peer: &PeerAddr) -> PeerAddr {
        let mut merged = peer.clone();
        let current = self.discovery.as_ref().and_then(|discovery| {
            let mut peers = discovery.peers().into_iter();
            peers.find(|near| Some(near.device_id) == peer.device_id)
        });
        if let Some(current) = current {
            for addr in current.lan_addrs {
                if !merged.lan_addrs.contains(&addr) {
                    merged.lan_addrs.push(addr);
                }
            }
            for addr in current.quic_addrs {
                if !merged.quic_addrs.contains(&addr) {
                    merged.quic_addrs.push(addr);
                }
            }
        }
        merged
    }
}

fn outgoing_key(fingerprint: Digest, peer: DeviceId) -> Digest {
    starlink_protocol::root_hash([&fingerprint, &peer.0])
}

/// Runs a transfer across as many connections as it takes.
async fn drive(node: Arc<Inner>, transfer: Arc<Transfer>, first: Option<Link>) {
    let _precise = PreciseTimers::request();
    let window = Duration::from_millis(node.config.reconnect_window_ms);
    let end = {
        let mut inbound = transfer.inbound_rx.lock().await;
        let mut work = transfer.work.lock().await;
        let mut next = first;
        let mut reason = String::from("connection lost");
        let mut deadline =
            (transfer.state() == TransferState::Reconnecting).then(|| Instant::now() + window);
        loop {
            let mut link = match next.take() {
                Some(link) => link,
                None => {
                    let obtained = tokio::select! {
                        biased;
                        () = transfer.cancel.cancelled() => break SessionEnd::Cancelled,
                        () = node.shutdown.cancelled() => break SessionEnd::Shutdown,
                        link = node.obtain_link(&transfer, &mut inbound, deadline, &reason) => link,
                    };
                    match obtained {
                        Ok(link) => link,
                        Err(error) => break SessionEnd::Failed(error),
                    }
                }
            };
            transfer.attach(&link);
            let before = transfer.moved_bytes();
            let path = link.session.path();
            let end = tokio::select! {
                biased;
                () = transfer.cancel.cancelled() => SessionEnd::Cancelled,
                () = node.shutdown.cancelled() => SessionEnd::Shutdown,
                // The peer reconnected before we noticed that the old link died.
                Some(newer) = inbound.recv() => {
                    next = Some(newer);
                    SessionEnd::Lost("replaced by a newer connection".into())
                }
                faster = node.find_faster(&transfer, link.peer.device_id, path) => {
                    let remote = faster.session.path().remote;
                    tracing::info!(id = %transfer.id, %remote, "moving to a faster route");
                    next = Some(faster);
                    SessionEnd::Lost("moving to a faster route".into())
                }
                end = node.session(&transfer, &mut work, &mut link) => end,
            };
            let end = match end {
                SessionEnd::Lost(reason) if next.is_none() => tokio::select! {
                    biased;
                    () = transfer.cancel.cancelled() => SessionEnd::Cancelled,
                    Some(newer) = inbound.recv() => {
                        next = Some(newer);
                        SessionEnd::Lost(reason)
                    }
                    last = link.last_word() => match last {
                        Some(ControlFrame::Cancel) => SessionEnd::PeerCancelled,
                        Some(ControlFrame::Error { message }) => {
                            SessionEnd::Failed(TransferError::Remote(message))
                        }
                        _ => SessionEnd::Lost(reason),
                    },
                },
                end => end,
            };
            transfer.detach();
            let goodbye = match &end {
                SessionEnd::Lost(lost) => {
                    tracing::debug!(id = %transfer.id, reason = %lost, "connection lost");
                    drop(link);
                    if let Work::Receive(Some(state)) = &mut *work {
                        // Late writes of the old connection belong to the resume bitmap.
                        state.flush(&node).await;
                    }
                    if transfer.advance(TransferState::Reconnecting).is_err() {
                        break SessionEnd::Cancelled;
                    }
                    if transfer.moved_bytes() > before || deadline.is_none() {
                        deadline = Some(Instant::now() + window);
                    }
                    reason.clone_from(lost);
                    continue;
                }
                SessionEnd::Completed => {
                    if transfer.advance(TransferState::Completed).is_err() {
                        tracing::debug!(id = %transfer.id, "cancelled after completion");
                    }
                    None
                }
                SessionEnd::Cancelled => Some(ControlFrame::Cancel),
                SessionEnd::Failed(error) => Some(ControlFrame::Error {
                    message: error.to_string(),
                }),
                SessionEnd::PeerCancelled | SessionEnd::Shutdown => None,
            };
            link.close_with(goodbye).await;
            break end;
        }
    };
    let last_state = match &end {
        SessionEnd::Cancelled | SessionEnd::PeerCancelled => Some(TransferState::Cancelled),
        SessionEnd::Failed(error) => Some(TransferState::Failed(error.clone())),
        SessionEnd::Completed | SessionEnd::Shutdown | SessionEnd::Lost(_) => None,
    };
    if let Some(state) = last_state {
        // Refused only when the user's own cancel got there first.
        let _ = transfer.advance(state);
    }
    node.wrap_up(&transfer, &end).await;
}

/// Offers a second network to the running session, on both devices.
async fn join(transfer: &Transfer, mut link: Link, network: BondNetwork) {
    let Some(transfer_id) = *lock(&transfer.wire_id) else {
        return;
    };
    link.network = name_of(network);
    let open = ControlFrame::Open(Intent::Bond {
        transfer_id,
        network,
    });
    if link.send(open).await.is_ok() {
        let _ = transfer.joins.0.try_send(Joining { link, bond: true });
    }
}

fn name_of(network: BondNetwork) -> Option<&'static str> {
    match network {
        BondNetwork::Lan => None,
        BondNetwork::Cable => Some(USB_CABLE),
        BondNetwork::MobileData => Some(MOBILE_DATA),
        BondNetwork::SecondInternet => Some(SECOND_INTERNET),
    }
}

async fn watch_networks(node: Arc<Inner>) {
    loop {
        tokio::select! {
            () = node.shutdown.cancelled() => return,
            () = tokio::time::sleep(NETWORK_CHECK) => {}
            () = node.started.notified() => {}
        }
        if lock(&node.transfers).is_empty() {
            continue;
        }
        let inner = node.clone();
        let Ok(lan) = tokio::task::spawn_blocking(move || inner.own_lan()).await else {
            return;
        };
        let (mut quic, relay_url) = node.router.quic_route().await;
        quic.truncate(MAX_QUIC_ADDRS);
        let now = Networks {
            lan,
            quic,
            relay_url,
        };
        node.networks.send_if_modified(|known| {
            let changed = *known != now;
            *known = now;
            changed
        });
    }
}

async fn accept_loop(node: Arc<Inner>, mut incoming: mpsc::Receiver<AuthenticatedSession>) {
    loop {
        let session = tokio::select! {
            () = node.shutdown.cancelled() => return,
            session = incoming.recv() => session,
        };
        let Some(session) = session else {
            return;
        };
        let handler = node.clone();
        node.tasks.spawn(async move {
            greet(&handler, Link::new(session)).await;
        });
    }
}

/// [`greet`] as a task of its own; boxed because `greet` starts it itself.
fn greet_boxed(node: Arc<Inner>, link: Link) -> Pin<Box<dyn Future<Output = ()> + Send>> {
    Box::pin(async move { greet(&node, link).await })
}

/// Waits until a new connection says what it is for.
async fn greet(node: &Arc<Inner>, mut link: Link) {
    // The losing half of a transport race closes without a word.
    while let Ok(Ok(frame)) = tokio::time::timeout(OPEN_TIMEOUT, link.recv()).await {
        match frame {
            ControlFrame::Open(intent) => return admit(node, link, intent).await,
            ControlFrame::DialMe { addrs, nonce } if !link.lan_blocked => {
                let peer = link.peer.device_id;
                match node.router.connect_back(peer, &addrs, node.lanes()).await {
                    Ok(session) => {
                        let reversed = Link::new(session);
                        let hello = ControlFrame::Open(Intent::Reverse { nonce });
                        if reversed.send(hello).await.is_ok() {
                            // From here on like any connection the peer opened.
                            node.tasks.spawn(greet_boxed(node.clone(), reversed));
                        }
                    }
                    Err(error) => {
                        tracing::debug!(%error, "cannot connect back either");
                        link.lan_blocked = true;
                        let _ = link.send(ControlFrame::DialFailed).await;
                    }
                }
            }
            _ => return,
        }
    }
}

/// Hands an incoming connection to its transfer, or starts a new one.
async fn admit(node: &Arc<Inner>, mut link: Link, intent: Intent) {
    let peer = link.peer.device_id;
    let transfer = match intent {
        Intent::Push { transfer_id, token } => {
            let mut invited = false;
            match token {
                Some(AccessToken::Ticket(token)) => {
                    link.verified = lock(&node.shares).push_tokens.contains(&token);
                }
                Some(AccessToken::Code(code)) => {
                    let code = code.parse::<PairingCode>().ok();
                    invited = lock(&node.shares).shown.iter().any(|shown| {
                        shown.transfer.is_none() && Some(&shown.code) == code.as_ref()
                    });
                    if !invited && node.by_wire_id(transfer_id, Direction::Receive).is_none() {
                        return refuse(link, "this code is no longer shown").await;
                    }
                }
                None => {}
            }
            match node.by_wire_id(transfer_id, Direction::Receive) {
                Some(known) => known,
                None => {
                    let undecided = |transfer: &Arc<Transfer>| {
                        transfer.direction == Direction::Receive
                            && transfer.peer_id().is_none()
                            && !transfer.state().is_terminal()
                    };
                    let waiting = node.all_transfers().iter().filter(|t| undecided(t)).count();
                    if waiting >= MAX_UNCONFIRMED {
                        return refuse(link, "too many pending requests").await;
                    }
                    let transfer = node.register(
                        transfer_id.to_string(),
                        Direction::Receive,
                        Route::Listen,
                        Some(transfer_id),
                        Work::Receive(None),
                    );
                    transfer.invited.store(invited, Ordering::Relaxed);
                    node.spawn_drive(transfer, Some(link));
                    return;
                }
            }
        }
        Intent::Pull { token } => {
            let id = {
                let shares = lock(&node.shares);
                match token {
                    AccessToken::Ticket(token) => {
                        link.verified = true;
                        shares.pull_tokens.get(&token).cloned()
                    }
                    AccessToken::Code(code) => code.parse::<PairingCode>().ok().and_then(|code| {
                        let shown = shares.shown.iter().find(|shown| shown.code == code);
                        shown.and_then(|shown| shown.transfer.clone())
                    }),
                }
            };
            match id.and_then(|id| node.transfer(&id).ok()) {
                Some(transfer) => transfer,
                None => return refuse(link, "nothing is shared under this ticket or code").await,
            }
        }
        Intent::Reverse { nonce } => {
            let waiting = lock(&node.shares).reverse.remove(&nonce);
            if let Some((expected, answer)) = waiting
                && expected == peer
            {
                let _ = answer.send(link);
            }
            return;
        }
        Intent::Assist { transfer_id } | Intent::Bond { transfer_id, .. } => {
            let bond = match intent {
                Intent::Bond { network, .. } => {
                    let is_local = matches!(network, BondNetwork::Lan | BondNetwork::Cable);
                    if is_local && !node.may_bond() {
                        return;
                    }
                    link.network = name_of(network);
                    true
                }
                _ => false,
            };
            let running = node.all_transfers().into_iter().find(|transfer| {
                *lock(&transfer.wire_id) == Some(transfer_id)
                    && transfer.peer_id() == Some(peer)
                    && !transfer.state().is_terminal()
            });
            if let Some(transfer) = running {
                let _ = transfer.joins.0.try_send(Joining { link, bond });
            }
            return;
        }
    };
    if transfer.peer_id().is_some_and(|bound| bound != peer) {
        return refuse(link, "already in use by another device").await;
    }
    match transfer.state() {
        TransferState::Completed => confirm_completed(&transfer, link).await,
        TransferState::Cancelled => link.close_with(Some(ControlFrame::Cancel)).await,
        TransferState::Failed(_) => {
            if transfer.advance(TransferState::Reconnecting).is_ok() {
                node.spawn_drive(transfer, Some(link));
            } else {
                refuse(link, "this transfer has failed").await;
            }
        }
        _ => {
            if let Err(rejected) = transfer.inbound_tx.try_send(link) {
                refuse(rejected.into_inner(), "busy").await;
            }
        }
    }
}

async fn refuse(link: Link, message: &str) {
    let error = ControlFrame::Error {
        message: message.to_owned(),
    };
    link.close_with(Some(error)).await;
}

/// The sender missed our final `Complete`; repeat it without moving any data.
async fn confirm_completed(transfer: &Transfer, mut link: Link) {
    let Some(root) = transfer
        .root()
        .filter(|_| transfer.direction == Direction::Receive)
    else {
        return refuse(link, "this transfer is already complete").await;
    };
    let exchange = async {
        let ControlFrame::TransferOffer { transfer_id, .. } = link.recv().await? else {
            return Ok(());
        };
        let mut received = BlockBitSet::new(transfer.stats.total_blocks.load(Ordering::Relaxed));
        for index in 0..received.len() {
            received.insert(index);
        }
        link.send(ControlFrame::TransferAccept {
            transfer_id,
            block_size: transfer.stats.block_size.load(Ordering::Relaxed),
        })
        .await?;
        link.send(ControlFrame::BitSetSync { received }).await?;
        while !matches!(link.recv().await?, ControlFrame::Complete { .. }) {}
        link.send(ControlFrame::Complete { root }).await
    };
    let result: Result<(), crate::link::Lost> = exchange.await;
    if let Err(lost) = result {
        tracing::debug!(reason = %lost.0, "peer left before the confirmation");
    }
    link.close_with(None).await;
}

async fn forward_discovery(node: Arc<Inner>, mut changes: broadcast::Receiver<DiscoveryEvent>) {
    loop {
        let change = tokio::select! {
            () = node.shutdown.cancelled() => return,
            change = changes.recv() => change,
        };
        let event = match change {
            Ok(DiscoveryEvent::PeerDiscovered(peer)) => NodeEvent::PeerDiscovered(nearby(&peer)),
            Ok(DiscoveryEvent::PeerUpdated(peer)) => NodeEvent::PeerUpdated(nearby(&peer)),
            Ok(DiscoveryEvent::PeerLost(id)) => NodeEvent::PeerLost {
                device_id: id.to_string(),
            },
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        };
        let _ = node.events.send(event);
    }
}
