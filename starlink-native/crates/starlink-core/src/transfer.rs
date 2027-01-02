use std::{
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use starlink_protocol::{
    ContentKind, DeviceId, Digest, Intent, Manifest, PeerAuth, TransferId,
    control::{Gauges, Networks},
};
use starlink_transport::{
    Losses, PathInfo, PeerAddr, TransportKind, TransportMode, TransportSession,
};
use tokio::sync::{Mutex as AsyncMutex, Notify, broadcast, mpsc, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    CoreError, Direction, NodeEvent, TransferError, TransferFile, TransferSnapshot, TransferState,
    bonding::PathId,
    fsm::TransferFsm,
    link::{Link, Lost},
    meter::BusyMeter,
    receive::ReceiveState,
    send::SendState,
};

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How this side gets a connection, first and after every drop.
#[derive(Debug, Clone)]
pub(crate) enum Route {
    Dial {
        peer: PeerAddr,
        mode: TransportMode,
        lanes: usize,
        intent: Intent,
        /// The address came from a ticket, which authenticates both sides.
        verified: bool,
    },
    Listen,
}

/// Direction-specific state that outlives a single connection.
pub(crate) enum Work {
    Send(SendState),
    Receive(Option<ReceiveState>),
}

/// How one connection ended.
#[derive(Debug)]
pub(crate) enum SessionEnd {
    Completed,
    /// This device cancelled.
    Cancelled,
    PeerCancelled,
    Lost(String),
    Failed(TransferError),
    Shutdown,
}

impl From<Lost> for SessionEnd {
    fn from(lost: Lost) -> Self {
        Self::Lost(lost.0)
    }
}

impl From<TransferError> for SessionEnd {
    fn from(error: TransferError) -> Self {
        Self::Failed(error)
    }
}

impl From<CoreError> for SessionEnd {
    /// The only core errors inside a session are refused transitions, which
    /// happen when `cancel` won the race.
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::IllegalTransition {
                from: TransferState::Cancelled,
                ..
            } => Self::Cancelled,
            other => Self::Failed(TransferError::Protocol(other.to_string())),
        }
    }
}

#[derive(Debug, Default)]
struct Clock {
    running_since: Option<Instant>,
    accumulated: Duration,
}

impl Clock {
    fn elapsed(&self) -> Duration {
        self.accumulated + self.running_since.map_or(Duration::ZERO, |at| at.elapsed())
    }

    fn stop(&mut self) {
        self.accumulated = self.elapsed();
        self.running_since = None;
    }

    fn start(&mut self) {
        self.running_since.get_or_insert_with(Instant::now);
    }
}

/// Counters, updated from many tasks without locking.
#[derive(Debug, Default)]
pub(crate) struct Stats {
    pub total_bytes: AtomicU64,
    pub total_blocks: AtomicU32,
    pub block_size: AtomicU32,
    pub file_count: AtomicU32,
    pub verified_bytes: AtomicU64,
    pub verified_blocks: AtomicU32,
    pub wire_bytes: AtomicU64,
    /// What really went through the network: less than `wire_bytes` when
    /// blocks were compressed.
    pub socket_bytes: AtomicU64,
    /// Reading the source files, or writing the received ones.
    pub disk: BusyMeter,
    pub fsync_us: AtomicU64,
    /// Time that lanes spent waiting for a free slab, added up over all lanes.
    pub pool_wait_us: AtomicU64,
    /// Time that sending lanes waited for the disk, added up over all lanes.
    pub starved_us: AtomicU64,
    /// Working QUIC lanes next to a TCP connection.
    pub assist_lanes: AtomicU32,
    pub resumed_bytes: AtomicU64,
    pub corrupt_blocks: AtomicU32,
    pub resent_blocks: AtomicU32,
    pub lanes: AtomicU32,
    pub verify_us: AtomicU64,
    pub finalize_us: AtomicU64,
    /// Data that TCP had to send again, and all it sent, over all lanes.
    pub tcp_resent: AtomicU64,
    pub tcp_sent: AtomicU64,
}

/// A connection that joins a running transfer.
pub(crate) struct Joining {
    pub link: Link,
    /// Another network, rather than QUIC next to TCP on the same one.
    pub bond: bool,
}

/// Connections on their way into the running session.
pub(crate) type Joins = (mpsc::Sender<Joining>, AsyncMutex<mpsc::Receiver<Joining>>);

#[derive(Debug, Clone)]
struct ActiveSession {
    id: PathId,
    network: Option<&'static str>,
    session: Arc<dyn TransportSession>,
    rtt_us: Arc<AtomicU64>,
    arrived: Arc<AtomicU64>,
    sent: Arc<AtomicU64>,
}

/// One network that carries a transfer right now.
#[derive(Debug, Clone)]
pub(crate) struct ActivePath {
    pub id: PathId,
    /// Its name, where the addresses do not tell.
    pub network: Option<&'static str>,
    pub info: PathInfo,
    /// File data that it moved so far.
    pub moved: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct RouteInfo {
    pub remote: String,
    pub rtt_ms: Option<f64>,
}

impl ActiveSession {
    fn new(id: PathId, link: &Link) -> Self {
        Self {
            id,
            network: link.network,
            session: link.session.clone(),
            rtt_us: link.rtt_us.clone(),
            arrived: link.arrived.clone(),
            sent: link.sent.clone(),
        }
    }

    fn route(&self) -> RouteInfo {
        let path = self.session.path();
        let measured = self.rtt_us.load(Ordering::Relaxed);
        RouteInfo {
            remote: path.remote,
            rtt_ms: path
                .rtt
                .map(|rtt| rtt.as_secs_f64() * 1e3)
                .or_else(|| (measured > 0).then_some(measured as f64 / 1e3)),
        }
    }
}

#[derive(Debug, Default)]
struct Details {
    peer: Option<PeerAuth>,
    active: Option<ActiveSession>,
    /// Networks next to `active`.
    others: Vec<ActiveSession>,
    /// Names of all networks that were used so far.
    networks: Vec<String>,
    /// Where the peer says it can be reached.
    peer_networks: Networks,
    last_transport: Option<TransportKind>,
    last_route: Option<RouteInfo>,
    clock: Clock,
    root: Option<Digest>,
    saved_paths: Vec<String>,
    manifest: Option<Arc<Manifest>>,
    sas_code: Option<String>,
    question: Option<Question>,
    lan_blocked: bool,
    gauges: Gauges,
    peer_gauges: Option<Gauges>,
}

/// What a person has to answer before the transfer goes on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Question {
    DoCodesMatch,
    AcceptOffer,
}

/// Files listed in a snapshot.
pub(crate) const PREVIEW_FILES: usize = 10;

/// Shared handle of one transfer: the state machine, controls and counters.
pub(crate) struct Transfer {
    pub id: String,
    pub direction: Direction,
    pub route: Route,
    /// Identifier used on the wire; known up front for pushes.
    pub wire_id: Mutex<Option<TransferId>>,
    /// The sender used the code that this device shows for receiving, so the
    /// person here already asked for the files.
    pub invited: AtomicBool,
    pub cancel: CancellationToken,
    pub paused: watch::Sender<bool>,
    pub offer_decision: watch::Sender<Option<bool>>,
    pub sas_decision: watch::Sender<Option<bool>>,
    /// Skips the current reconnect delay.
    pub retry_now: Notify,
    pub inbound_tx: mpsc::Sender<Link>,
    pub inbound_rx: AsyncMutex<mpsc::Receiver<Link>>,
    pub joins: Joins,
    pub work: AsyncMutex<Work>,
    pub stats: Stats,
    fsm: Mutex<TransferFsm>,
    details: Mutex<Details>,
    events: broadcast::Sender<NodeEvent>,
}

impl Transfer {
    pub fn new(
        id: String,
        direction: Direction,
        route: Route,
        wire_id: Option<TransferId>,
        work: Work,
        events: broadcast::Sender<NodeEvent>,
    ) -> Arc<Self> {
        let (inbound_tx, inbound_rx) = mpsc::channel(2);
        let (join_tx, join_rx) = mpsc::channel(4);
        Arc::new(Self {
            id,
            direction,
            route,
            wire_id: Mutex::new(wire_id),
            invited: AtomicBool::new(false),
            cancel: CancellationToken::new(),
            paused: watch::Sender::new(false),
            offer_decision: watch::Sender::new(None),
            sas_decision: watch::Sender::new(None),
            retry_now: Notify::new(),
            inbound_tx,
            inbound_rx: AsyncMutex::new(inbound_rx),
            joins: (join_tx, AsyncMutex::new(join_rx)),
            work: AsyncMutex::new(work),
            stats: Stats::default(),
            fsm: Mutex::new(TransferFsm::new()),
            details: Mutex::default(),
            events,
        })
    }

    pub fn state(&self) -> TransferState {
        lock(&self.fsm).state().clone()
    }

    /// The only way to change state. Emits an event for every real change.
    pub fn advance(&self, next: TransferState) -> Result<(), CoreError> {
        let mut fsm = lock(&self.fsm);
        if fsm.advance(next.clone())? {
            {
                let mut details = lock(&self.details);
                if next == TransferState::Transferring {
                    details.clock.start();
                } else {
                    details.clock.stop();
                }
            }
            tracing::debug!(id = %self.id, state = ?next, "transfer state");
            // Sent under the lock, so observers see changes in order.
            let _ = self.events.send(NodeEvent::StateChanged {
                transfer_id: self.id.clone(),
                direction: self.direction,
                state: next,
            });
        }
        Ok(())
    }

    pub fn emit(&self, event: NodeEvent) {
        let _ = self.events.send(event);
    }

    /// Applies a pause or resume from either side.
    pub fn set_paused(&self, paused: bool) -> Result<(), CoreError> {
        self.advance(if paused {
            TransferState::Paused
        } else {
            TransferState::Transferring
        })?;
        self.paused.send_replace(paused);
        Ok(())
    }

    /// Progress present before this run moved any byte came from an earlier one.
    pub fn note_resumed(&self) {
        if self.stats.wire_bytes.load(Ordering::Relaxed) == 0 {
            let present = self.stats.verified_bytes.load(Ordering::Relaxed);
            self.stats.resumed_bytes.store(present, Ordering::Relaxed);
        }
    }

    pub fn peer_id(&self) -> Option<DeviceId> {
        lock(&self.details).peer.as_ref().map(|peer| peer.device_id)
    }

    pub fn bind_peer(&self, peer: &PeerAuth) {
        lock(&self.details).peer = Some(peer.clone());
    }

    pub fn attach(&self, link: &Link) {
        let mut details = lock(&self.details);
        details.last_transport = Some(link.session.path().kind);
        details.lan_blocked = link.lan_blocked;
        details.peer_gauges = None;
        details.active = Some(ActiveSession::new(0, link));
        details.others.clear();
        details.peer_networks = Networks::default();
    }

    /// The main connection first.
    pub fn set_paths<'a>(&self, paths: impl Iterator<Item = (PathId, &'a Link)>) {
        let mut paths = paths.map(|(id, link)| ActiveSession::new(id, link));
        let mut details = lock(&self.details);
        details.active = paths.next();
        details.others = paths.collect();
    }

    pub fn paths(&self) -> Vec<ActivePath> {
        let details = lock(&self.details);
        let active = details.active.iter().chain(&details.others);
        active
            .map(|path| ActivePath {
                id: path.id,
                network: path.network,
                info: path.session.path(),
                moved: path.arrived.load(Ordering::Relaxed) + path.sent.load(Ordering::Relaxed),
            })
            .collect()
    }

    /// Remembers which networks carried this transfer, in words people know.
    pub fn note_network(&self, name: &str) {
        let mut details = lock(&self.details);
        if !details.networks.iter().any(|known| known == name) {
            details.networks.push(name.to_owned());
        }
    }

    pub fn set_peer_networks(&self, networks: Networks) {
        lock(&self.details).peer_networks = networks;
    }

    pub fn peer_networks(&self) -> Networks {
        lock(&self.details).peer_networks.clone()
    }

    pub fn detach(&self) {
        self.stats.lanes.store(0, Ordering::Relaxed);
        self.stats.assist_lanes.store(0, Ordering::Relaxed);
        let mut details = lock(&self.details);
        details.others.clear();
        if let Some(active) = details.active.take() {
            details.last_route = Some(active.route());
        }
    }

    pub fn finish(&self, root: Digest, saved_paths: Vec<String>) {
        let mut details = lock(&self.details);
        details.root = Some(root);
        details.saved_paths = saved_paths;
    }

    pub fn set_manifest(&self, manifest: Arc<Manifest>) {
        lock(&self.details).manifest = Some(manifest);
    }

    pub fn set_sas_code(&self, code: &str) {
        lock(&self.details).sas_code = Some(code.to_owned());
    }

    /// Set before the matching event is sent and cleared once answered.
    pub fn set_question(&self, question: Option<Question>) {
        lock(&self.details).question = question;
    }

    /// The peer is on this same network, but neither side could reach the
    /// other's LAN port.
    pub fn lan_blocked(&self) -> bool {
        lock(&self.details).lan_blocked
    }

    pub fn set_gauges(&self, gauges: Gauges) {
        lock(&self.details).gauges = gauges;
    }

    pub fn gauges(&self) -> Gauges {
        lock(&self.details).gauges
    }

    pub fn set_peer_gauges(&self, gauges: Gauges) {
        lock(&self.details).peer_gauges = Some(gauges);
    }

    pub fn peer_gauges(&self) -> Option<Gauges> {
        lock(&self.details).peer_gauges
    }

    /// Slow-downs and lost packets of the current connection, as QUIC counts
    /// them.
    pub fn losses(&self) -> Option<Losses> {
        lock(&self.details).active.as_ref()?.session.losses()
    }

    pub fn files(&self, limit: usize) -> Vec<TransferFile> {
        let manifest = lock(&self.details).manifest.clone();
        manifest.map_or_else(Vec::new, |manifest| {
            let files = manifest.files.iter().take(limit);
            files
                .map(|file| TransferFile {
                    path: file.path.clone(),
                    size: file.size,
                })
                .collect()
        })
    }

    pub fn root(&self) -> Option<Digest> {
        lock(&self.details).root
    }

    pub fn active_lanes(&self) -> u32 {
        self.stats.lanes.load(Ordering::Relaxed)
    }

    pub fn assist_lanes(&self) -> u32 {
        self.stats.assist_lanes.load(Ordering::Relaxed)
    }

    /// Bytes to base speed on: socket-drained when sending, verified and
    /// written when receiving.
    pub fn moved_bytes(&self) -> u64 {
        match self.direction {
            Direction::Send => self.stats.wire_bytes.load(Ordering::Relaxed),
            Direction::Receive => self
                .stats
                .verified_bytes
                .load(Ordering::Relaxed)
                .saturating_sub(self.stats.resumed_bytes.load(Ordering::Relaxed)),
        }
    }

    /// The route in use, or the last one after the transfer ended.
    pub fn route_info(&self) -> Option<RouteInfo> {
        let ended = self.state().is_terminal();
        let details = lock(&self.details);
        match &details.active {
            Some(active) => Some(active.route()),
            None => details.last_route.clone().filter(|_| ended),
        }
    }

    pub fn snapshot(&self) -> TransferSnapshot {
        let state = self.state();
        let ended = state.is_terminal();
        let mut details = lock(&self.details);
        if let Some(active) = &details.active {
            details.last_transport = Some(active.session.path().kind);
        }
        let load = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        let load32 = |counter: &AtomicU32| counter.load(Ordering::Relaxed);
        TransferSnapshot {
            transfer_id: self.id.clone(),
            direction: self.direction,
            state,
            peer_id: details.peer.as_ref().map(|peer| peer.device_id.to_string()),
            peer_name: details.peer.as_ref().map(|peer| peer.device_name.clone()),
            transport: details.last_transport,
            networks: details.networks.clone(),
            speed_test: details
                .manifest
                .as_ref()
                .is_some_and(|manifest| manifest.content == ContentKind::SpeedTest),
            file_count: load32(&self.stats.file_count),
            total_bytes: load(&self.stats.total_bytes),
            verified_bytes: load(&self.stats.verified_bytes),
            wire_bytes: load(&self.stats.wire_bytes),
            resumed_bytes: load(&self.stats.resumed_bytes),
            total_blocks: load32(&self.stats.total_blocks),
            verified_blocks: load32(&self.stats.verified_blocks),
            corrupt_blocks: load32(&self.stats.corrupt_blocks),
            resent_blocks: load32(&self.stats.resent_blocks),
            transfer_ms: details.clock.elapsed().as_secs_f64() * 1e3,
            verify_ms: load(&self.stats.verify_us) as f64 / 1e3,
            finalize_ms: load(&self.stats.finalize_us) as f64 / 1e3,
            root_hash: details.root.map(|root| DeviceId(root).to_string()),
            saved_paths: details.saved_paths.clone(),
            content: details
                .manifest
                .as_ref()
                .map_or(ContentKind::Files, |manifest| manifest.content),
            preview: details.manifest.as_ref().map_or_else(Vec::new, |manifest| {
                let files = manifest.files.iter().take(PREVIEW_FILES);
                files.map(|file| file.path.clone()).collect()
            }),
            sas_code: details.sas_code.clone(),
            awaiting_sas: details.question == Some(Question::DoCodesMatch) && !ended,
            awaiting_accept: details.question == Some(Question::AcceptOffer) && !ended,
        }
    }
}

/// Resolves once the transfer is not paused.
pub(crate) async fn unpaused(paused: &mut watch::Receiver<bool>) {
    // An error means the transfer is gone, and with it this task.
    let _ = paused.wait_for(|paused| !paused).await;
}
