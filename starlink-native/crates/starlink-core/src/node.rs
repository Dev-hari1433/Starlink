use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant},
};

use starlink_discovery::{
    Advertisement, Discovery, DiscoveryEvent, NearbyPeer, PairingCode, Ticket,
};
use starlink_protocol::{
    BlockBitSet, ControlFrame, DeviceId, DeviceIdentity, Digest, Intent, TransferId,
    control::PullToken, derive_sas,
};
use starlink_storage::{
    CheckpointStore, IoPool, PayloadSource, SlabPool, SlabPoolStats, SourceSet, StorageError,
    TrustedPeer,
};
use starlink_transport::{
    AuthenticatedSession, MAX_LANES, PeerAddr, RouterConfig, TransportMode, TransportRouter,
};
use tokio::sync::{broadcast, mpsc};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    CoreError, Direction, DoctorReport, NearbyDevice, NodeConfig, NodeEvent, PeerTarget, ShareInfo,
    TelemetryEvent, TransferError, TransferFile, TransferSnapshot, TransferState, doctor,
    link::Link,
    receive,
    send::{self, SendState},
    telemetry,
    transfer::{Question, Route, SessionEnd, Transfer, Work, lock},
};

const EVENT_BACKLOG: usize = 1024;
/// How long a new connection may take to say what it wants.
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
/// How long to wait for a nearby device to show up in mDNS.
const NEARBY_WAIT: Duration = Duration::from_secs(5);
const FIRST_CONNECT_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_millis(200);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(2);
/// Strangers waiting for a decision at the same time.
const MAX_UNCONFIRMED: usize = 8;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

/// Shared state of a node.
pub(crate) struct Inner {
    pub config: NodeConfig,
    pub store: Arc<CheckpointStore>,
    pub pool: SlabPool,
    pub io: IoPool,
    pub shutdown: CancellationToken,
    pub telemetry: broadcast::Sender<TelemetryEvent>,
    pub identity: Arc<DeviceIdentity>,
    pub router: TransportRouter,
    settings: Mutex<Settings>,
    discovery: Option<Discovery>,
    events: broadcast::Sender<NodeEvent>,
    transfers: Mutex<HashMap<String, Arc<Transfer>>>,
    shares: Mutex<Shares>,
    tasks: TaskTracker,
    #[cfg(feature = "fault-injection")]
    corrupted: std::sync::atomic::AtomicBool,
}

/// What the user may change while the node runs.
struct Settings {
    mode: TransportMode,
    download_dir: PathBuf,
}

/// Secrets this device handed out.
#[derive(Default)]
struct Shares {
    /// Tickets of our own `share` calls, by transfer.
    pull_tokens: HashMap<[u8; 16], String>,
    codes: HashMap<PairingCode, String>,
    /// Tickets that allow others to send to us.
    push_tokens: HashSet<[u8; 16]>,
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
            Discovery::start(identity.id())
                .inspect_err(|error| tracing::warn!(%error, "nearby discovery unavailable"))
                .ok()
        } else {
            None
        };
        let inner = Arc::new(Inner {
            pool: SlabPool::new(config.profile.memory()),
            store: Arc::new(store),
            io,
            shutdown: CancellationToken::new(),
            settings: Mutex::new(Settings {
                mode: config.mode,
                download_dir: config.download_dir.clone(),
            }),
            telemetry: broadcast::Sender::new(EVENT_BACKLOG),
            identity,
            router,
            discovery,
            events: broadcast::Sender::new(EVENT_BACKLOG),
            transfers: Mutex::default(),
            shares: Mutex::default(),
            tasks: TaskTracker::new(),
            #[cfg(feature = "fault-injection")]
            corrupted: std::sync::atomic::AtomicBool::new(false),
            config,
        });
        inner.advertise(None);
        inner.tasks.spawn(telemetry::run(inner.clone()));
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

    /// One event per active transfer every 200 ms.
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

    /// Folder for transfers accepted from now on.
    pub fn set_download_dir(&self, dir: impl Into<PathBuf>) {
        lock(&self.inner.settings).download_dir = dir.into();
    }

    pub fn download_dir(&self) -> PathBuf {
        self.inner.download_dir()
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
        let code = match &self.inner.discovery {
            Some(_) => Some(PairingCode::random()?),
            None => None,
        };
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
            shares.pull_tokens.insert(token, transfer.id.clone());
            if let Some(code) = &code {
                shares.codes.insert(code.clone(), transfer.id.clone());
            }
        }
        self.inner.advertise(code.clone());
        let ticket = self.inner.ticket(token).await.to_string();
        self.inner.spawn_drive(transfer.clone(), None);
        Ok(ShareInfo {
            transfer_id: transfer.id.clone(),
            ticket,
            code: code.map(|code| code.to_string()),
        })
    }

    /// Connects to `target` and offers `sources`. Returns the transfer id.
    pub async fn send(
        &self,
        sources: Vec<PayloadSource>,
        target: PeerTarget,
    ) -> Result<String, CoreError> {
        let (peer, credential) = self.inner.resolve(&target).await?;
        let device_id = peer
            .device_id
            .ok_or_else(|| CoreError::PeerNotFound(format!("{target:?}")))?;
        let work = self.inner.scan(sources).await?;
        let Work::Send(state) = &work else {
            return Err(CoreError::NotApplicable("sending"));
        };
        let wire_id = self.inner.wire_id(state.fingerprint, device_id).await?;
        let token = match credential {
            Credential::Ticket(token) => Some(token),
            Credential::Code(_) | Credential::None => None,
        };
        let transfer = self.inner.register(
            TransferId::random()?.to_string(),
            Direction::Send,
            Route::Dial {
                peer,
                mode: self.inner.mode(),
                lanes: self.inner.lanes(),
                verified: token.is_some(),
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

    /// Connects to a sharing device and receives its files. Returns the
    /// transfer id.
    pub async fn receive_from(&self, target: PeerTarget) -> Result<String, CoreError> {
        let (peer, credential) = self.inner.resolve(&target).await?;
        let (token, verified) = match credential {
            Credential::Ticket(token) => (PullToken::Ticket(token), true),
            Credential::Code(code) => (PullToken::Code(code.to_string()), false),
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

fn peer_addr(peer: &NearbyPeer) -> PeerAddr {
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

    pub fn all_transfers(&self) -> Vec<Arc<Transfer>> {
        lock(&self.transfers).values().cloned().collect()
    }

    fn transfer(&self, id: &str) -> Result<Arc<Transfer>, CoreError> {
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
                state.source.plan().total_bytes(),
                state.source.plan().total_blocks(),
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
        transfer
    }

    async fn scan(&self, sources: Vec<PayloadSource>) -> Result<Work, CoreError> {
        let state = self
            .io
            .run(move || {
                let source = SourceSet::scan(&sources)?;
                let fingerprint = source.fingerprint()?;
                Ok::<_, StorageError>(SendState::new(source, fingerprint))
            })
            .await?;
        Ok(Work::Send(state))
    }

    async fn ticket(&self, session_token: [u8; 16]) -> Ticket {
        let (quic_addrs, relay_url) = self.router.quic_route().await;
        Ticket {
            endpoint_id: self.identity.id(),
            lan_addrs: self.router.lan_addrs(),
            quic_addrs,
            relay_url,
            session_token,
        }
    }

    fn advertise(&self, code: Option<PairingCode>) {
        let Some(discovery) = &self.discovery else {
            return;
        };
        let advertisement = Advertisement {
            device_id: self.identity.id(),
            device_name: self.config.device_name.clone(),
            lan_port: self.router.lan_port(),
            quic_port: self.router.quic_port(),
            code,
        };
        if let Err(error) = discovery.advertise(&advertisement) {
            tracing::warn!(%error, "cannot announce this device");
        }
    }

    async fn resolve(&self, target: &PeerTarget) -> Result<(PeerAddr, Credential), CoreError> {
        match target {
            PeerTarget::Ticket(text) => {
                let ticket: Ticket = text.parse()?;
                let peer = PeerAddr {
                    device_id: Some(ticket.endpoint_id),
                    lan_addrs: ticket.lan_addrs,
                    quic_addrs: ticket.quic_addrs,
                    relay_url: ticket.relay_url,
                };
                Ok((peer, Credential::Ticket(ticket.session_token)))
            }
            PeerTarget::Code(text) => {
                let code: PairingCode = text.parse()?;
                let peer = self
                    .find_nearby(text, |discovery| discovery.find_by_code(&code))
                    .await?;
                Ok((peer_addr(&peer), Credential::Code(code)))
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
            let code_expired = {
                let mut shares = lock(&self.shares);
                shares.pull_tokens.retain(|_, id| *id != transfer.id);
                let before = shares.codes.len();
                shares.codes.retain(|_, id| *id != transfer.id);
                before != shares.codes.len()
            };
            if code_expired && !self.shutdown.is_cancelled() {
                self.advertise(None);
            }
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
                Ok(authenticated) => {
                    let mut link = Link::new(authenticated);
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
            let end = tokio::select! {
                biased;
                () = transfer.cancel.cancelled() => SessionEnd::Cancelled,
                () = node.shutdown.cancelled() => SessionEnd::Shutdown,
                // The peer reconnected before we noticed that the old link died.
                Some(newer) = inbound.recv() => {
                    next = Some(newer);
                    SessionEnd::Lost("replaced by a newer connection".into())
                }
                end = node.session(&transfer, &mut work, &mut link) => end,
            };
            let end = match end {
                SessionEnd::Lost(reason) if next.is_none() => tokio::select! {
                    biased;
                    () = transfer.cancel.cancelled() => SessionEnd::Cancelled,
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
            let mut link = Link::new(session);
            // The losing half of a transport race closes without a word.
            if let Ok(Ok(ControlFrame::Open(intent))) =
                tokio::time::timeout(OPEN_TIMEOUT, link.recv()).await
            {
                admit(&handler, link, intent).await;
            }
        });
    }
}

/// Hands an incoming connection to its transfer, or starts a new one.
async fn admit(node: &Arc<Inner>, mut link: Link, intent: Intent) {
    let peer = link.peer.device_id;
    let transfer = match intent {
        Intent::Push { transfer_id, token } => {
            link.verified =
                token.is_some_and(|token| lock(&node.shares).push_tokens.contains(&token));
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
                    node.spawn_drive(transfer, Some(link));
                    return;
                }
            }
        }
        Intent::Pull { token } => {
            let id = {
                let shares = lock(&node.shares);
                match token {
                    PullToken::Ticket(token) => {
                        link.verified = true;
                        shares.pull_tokens.get(&token).cloned()
                    }
                    PullToken::Code(code) => code
                        .parse::<PairingCode>()
                        .ok()
                        .and_then(|code| shares.codes.get(&code).cloned()),
                }
            };
            match id.and_then(|id| node.transfer(&id).ok()) {
                Some(transfer) => transfer,
                None => return refuse(link, "nothing is shared under this ticket or code").await,
            }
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
        link.send(ControlFrame::TransferAccept { transfer_id })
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
