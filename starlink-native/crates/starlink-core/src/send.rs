use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use starlink_protocol::{
    BLOCK_SIZE, BlockBitSet, BlockLayout, ContentKind, ControlFrame, DataHeader, Digest,
    DigestLedger, ProtocolError, TransferId, TransferPlan, control::Gauges, hash_block,
};
use starlink_storage::{Slab, SourceSet, StorageError};
use starlink_transport::{
    LaneTx, MAX_QUIC_LANES, TcpHealth, TransportKind, TransportMode, TransportSession,
};
use tokio::{
    sync::{Mutex as AsyncMutex, Notify, mpsc, watch},
    task::JoinSet,
};
use tokio_util::task::AbortOnDropHandle;

use crate::{
    TransferError, TransferState,
    bonding::{Bundle, Heard, PathId, Scheduler},
    compress::is_packed,
    link::Link,
    node::Inner,
    ramp::{CABLE_LANES, Ramp, Step, View},
    transfer::{Joining, Route, SessionEnd, Transfer, lock, unpaused},
};

/// Without any acknowledged block for this long, the route is considered dead.
pub(crate) const STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// A block that keeps arriving damaged points to a broken device, not a glitch.
pub(crate) const MAX_RESENDS: u32 = 64;
/// Blocks read ahead of the lanes.
const EXTRA_READERS: usize = 2;
/// How often the devices tell each other what they measured.
pub(crate) const GAUGES_INTERVAL: Duration = Duration::from_secs(1);
const LARGE_BLOCK: u32 = BLOCK_SIZE as u32;
/// How often the lane controller looks at the speed.
const RAMP_INTERVAL: Duration = Duration::from_millis(50);
/// A lane remembers this many of its blocks, more than can be under way.
const LANE_MEMORY: usize = 32;
/// Pause of a lane whose network is too slow to help with what is left.
const UNWANTED: Duration = Duration::from_millis(20);

/// Sender state that survives reconnects.
pub(crate) struct SendState {
    pub source: Arc<SourceSet>,
    pub fingerprint: Digest,
    /// Follows the block size that the receiver chose.
    pub plan: Arc<TransferPlan>,
    pub ledger: Arc<Mutex<DigestLedger>>,
}

impl SendState {
    pub fn new(
        source: SourceSet,
        fingerprint: Digest,
        block_size: u32,
    ) -> Result<Self, ProtocolError> {
        let plan = TransferPlan::new(source.manifest(), block_size)?;
        Ok(Self {
            source: Arc::new(source),
            fingerprint,
            ledger: Arc::new(Mutex::new(DigestLedger::new(plan.total_blocks()))),
            plan: Arc::new(plan),
        })
    }

    /// Switches to the block size that the receiver works with.
    fn use_block_size(&mut self, block_size: u32, limit: u32) -> Result<(), ProtocolError> {
        if block_size > limit {
            return Err(ProtocolError::BadBlockSize(block_size));
        }
        if block_size != self.plan.block_size() {
            let plan = TransferPlan::new(self.source.manifest(), block_size)?;
            self.ledger = Arc::new(Mutex::new(DigestLedger::new(plan.total_blocks())));
            self.plan = Arc::new(plan);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Job {
    Send {
        index: u32,
        retransmit: bool,
    },
    /// The receiver has it from an earlier run; only the digest is missing here.
    HashOnly {
        index: u32,
    },
}

/// Blocks still to be processed. Resends go first.
#[derive(Default)]
struct Queue {
    jobs: Mutex<VecDeque<Job>>,
    added: Notify,
}

impl Queue {
    fn push_front(&self, job: Job) {
        lock(&self.jobs).push_front(job);
        self.added.notify_one();
    }

    async fn next(&self) -> Job {
        loop {
            let added = self.added.notified();
            if let Some(job) = lock(&self.jobs).pop_front() {
                return job;
            }
            added.await;
        }
    }
}

struct ReadyBlock {
    index: u32,
    retransmit: bool,
    digest: Digest,
    payload: Slab,
    compressed: bool,
}

enum Event {
    Hashed,
    Lost(PathId, String),
    Failed(TransferError),
}

/// Everything the reader and lane tasks share.
struct Pipeline {
    node: Arc<Inner>,
    transfer: Arc<Transfer>,
    source: Arc<SourceSet>,
    plan: Arc<TransferPlan>,
    ledger: Arc<Mutex<DigestLedger>>,
    queue: Queue,
    ready: AsyncMutex<mpsc::Receiver<ReadyBlock>>,
    scheduler: Mutex<Scheduler>,
    events: mpsc::Sender<Event>,
    /// Files that turned out not to shrink.
    incompressible: Mutex<HashSet<u32>>,
}

/// What the lanes of one connection share.
struct Path {
    id: PathId,
    /// QUIC lanes next to TCP ones, on the same network.
    assist: bool,
    /// Payload bytes sent.
    sent: Arc<AtomicU64>,
    /// What each TCP lane's socket reports.
    health: Mutex<HashMap<usize, TcpHealth>>,
}

/// One connection with its lanes. Dropping it stops them.
struct Carrier {
    path: Arc<Path>,
    /// Lanes that may work.
    allowed: watch::Sender<usize>,
    /// Decides about the lanes of a TCP connection.
    ramp: Option<Ramp>,
    _lanes: AbortOnDropHandle<()>,
}

impl Carrier {
    fn start(pipeline: &Arc<Pipeline>, id: PathId, link: &Link, assist: bool, alone: bool) -> Self {
        let over_tcp = link.session.path().kind == TransportKind::LanTcp;
        let max = if assist {
            MAX_QUIC_LANES
        } else {
            pipeline.node.lanes()
        };
        let may_assist = alone && pipeline.node.mode() == TransportMode::Auto;
        let ramp = (over_tcp && !assist)
            .then(|| Ramp::new(Instant::now(), max, may_assist, link.round_trip()));
        if let Some(ramp) = &ramp {
            tracing::debug!(id, rtt = ?link.round_trip(), lanes = ramp.lanes(), "TCP lanes at the start");
        }
        let path = Arc::new(Path {
            id,
            assist,
            sent: link.sent.clone(),
            health: Mutex::default(),
        });
        let allowed = watch::Sender::new(ramp.as_ref().map_or(max, Ramp::lanes));
        lock(&pipeline.scheduler).add(id, Instant::now());
        let lanes = run_lanes(
            pipeline.clone(),
            path.clone(),
            link.session.clone(),
            allowed.subscribe(),
            max,
        );
        Self {
            path,
            allowed,
            ramp,
            _lanes: AbortOnDropHandle::new(tokio::spawn(lanes)),
        }
    }

    fn sent(&self) -> u64 {
        self.path.sent.load(Ordering::Relaxed)
    }
}

/// Sends everything the receiver is missing over one connection, and over those
/// that join it.
pub(crate) async fn run(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &mut SendState,
    wire_id: TransferId,
    link: &mut Link,
) -> SessionEnd {
    match session(node, transfer, state, wire_id, link).await {
        Ok(end) | Err(end) => end,
    }
}

async fn session(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &mut SendState,
    wire_id: TransferId,
    link: &mut Link,
) -> Result<SessionEnd, SessionEnd> {
    let resuming = transfer.state() == TransferState::Reconnecting;
    if !resuming {
        transfer.advance(TransferState::Offering)?;
    }
    link.send(ControlFrame::TransferOffer {
        transfer_id: wire_id,
        manifest: state.source.manifest().as_ref().clone(),
        max_block_size: node.config.profile.memory().block_size(),
    })
    .await?;
    let limit = node.config.profile.memory().block_size();
    let received = await_acceptance(state, limit, wire_id, link).await?;

    let plan = state.plan.clone();
    transfer
        .stats
        .block_size
        .store(plan.block_size(), Ordering::Relaxed);
    transfer
        .stats
        .total_blocks
        .store(plan.total_blocks(), Ordering::Relaxed);
    let mut acked = received;
    set_progress(transfer, &plan, &acked);
    transfer.note_resumed();

    let mut pausing = Pausing::start(transfer, link).await?;

    // The same amount of data read ahead, whatever the block size. More than
    // the fastest case needs would only push useful data out of the CPU's cache.
    let readers = (node.lanes().min(CABLE_LANES) + EXTRA_READERS)
        * if plan.block_size() < LARGE_BLOCK {
            2
        } else {
            1
        };
    let (ready_tx, ready_rx) = mpsc::channel(readers);
    let (event_tx, mut events) = mpsc::channel(64);
    let left = acked
        .iter_missing()
        .map(|index| plan.content_len(index))
        .sum();
    let pipeline = Arc::new(Pipeline {
        node: node.clone(),
        transfer: transfer.clone(),
        source: state.source.clone(),
        plan: plan.clone(),
        ledger: state.ledger.clone(),
        queue: Queue::default(),
        ready: AsyncMutex::new(ready_rx),
        scheduler: Mutex::new(Scheduler::new(left)),
        events: event_tx,
        incompressible: Mutex::default(),
    });
    {
        let ledger = lock(&state.ledger);
        let mut jobs = lock(&pipeline.queue.jobs);
        jobs.extend(acked.iter_missing().map(|index| Job::Send {
            index,
            retransmit: false,
        }));
        jobs.extend(
            acked
                .iter_set()
                .filter(|index| ledger.get(*index).is_none())
                .map(|index| Job::HashOnly { index }),
        );
    }
    let mut tasks = JoinSet::new();
    for _ in 0..readers {
        tasks.spawn(read_blocks(pipeline.clone(), ready_tx.clone()));
    }
    let mut carriers = vec![Carrier::start(&pipeline, 0, link, false, true)];
    let mut bundle = Bundle::new(link, transfer.clone());
    let mut joins = transfer.joins.1.lock().await;
    let mut ramp_ticks = tokio::time::interval(RAMP_INTERVAL);
    ramp_ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut networks = node.networks.subscribe();
    networks.mark_changed();

    let mut paused = transfer.paused.subscribe();
    paused.borrow_and_update();
    let mut last_progress = Instant::now();
    let mut stall_check = tokio::time::interval(Duration::from_secs(1));
    let mut resends = 0u32;
    let mut sent_gauges = Gauges::default();
    let mut offered_root: Option<Digest> = None;
    loop {
        if offered_root.is_none() && acked.is_complete() {
            let root = lock(&state.ledger).root();
            if let Some(root) = root {
                let source = state.source.clone();
                node.io
                    .run(move || source.verify_unchanged())
                    .await
                    .map_err(TransferError::from)?;
                transfer.advance(TransferState::Verifying)?;
                bundle.send(ControlFrame::Complete { root }).await?;
                offered_root = Some(root);
            }
        }
        if bundle.take_moved() {
            // What was said last may be lost with the old connection.
            bundle.send(pausing.repeat()).await?;
            if let Some(root) = offered_root {
                bundle.send(ControlFrame::Complete { root }).await?;
            }
            networks.mark_changed();
        }
        // The QUIC lanes work for the connection that asked for them.
        let assisting: u64 = carriers
            .iter()
            .filter(|carrier| carrier.path.assist)
            .map(Carrier::sent)
            .sum();
        tokio::select! {
            heard = bundle.recv() => match heard? {
                Heard::Gone(path) => release(&pipeline, &mut carriers, path, &acked),
                Heard::Frame(frame) => match frame {
                    ControlFrame::BlockAck { indices } => {
                        let now = Instant::now();
                        let mut scheduler = lock(&pipeline.scheduler);
                        for index in indices {
                            scheduler.confirmed(index, now);
                            if acked.insert(index) {
                                transfer.stats.verified_blocks.fetch_add(1, Ordering::Relaxed);
                                transfer
                                    .stats
                                    .verified_bytes
                                    .fetch_add(plan.content_len(index), Ordering::Relaxed);
                            }
                        }
                        last_progress = now;
                    }
                    ControlFrame::BlockResendRequest { block_index } => {
                        plan.block(block_index).map_err(TransferError::from)?;
                        resends += 1;
                        transfer.stats.corrupt_blocks.fetch_add(1, Ordering::Relaxed);
                        if resends > MAX_RESENDS {
                            return Err(TransferError::Integrity("too many damaged blocks".into()).into());
                        }
                        transfer.stats.resent_blocks.fetch_add(1, Ordering::Relaxed);
                        lock(&pipeline.scheduler).confirmed(block_index, Instant::now());
                        pipeline.queue.push_front(Job::Send { index: block_index, retransmit: true });
                    }
                    ControlFrame::BitSetSync { received } => {
                        received
                            .validate(plan.total_blocks())
                            .map_err(TransferError::from)?;
                        let now = Instant::now();
                        let mut scheduler = lock(&pipeline.scheduler);
                        for index in received.iter_set() {
                            scheduler.confirmed(index, now);
                            acked.insert(index);
                        }
                        drop(scheduler);
                        set_progress(transfer, &plan, &acked);
                    }
                    ControlFrame::SetPaused { paused, change } => {
                        pausing.heard(transfer, paused, change)?;
                    }
                    ControlFrame::Complete { root } => {
                        return if Some(root) == offered_root {
                            transfer.finish(root, Vec::new());
                            Ok(SessionEnd::Completed)
                        } else {
                            Err(TransferError::Integrity("root hash mismatch".into()).into())
                        };
                    }
                    ControlFrame::Cancel => return Ok(SessionEnd::PeerCancelled),
                    ControlFrame::Error { message } => {
                        return Err(TransferError::Remote(message).into());
                    }
                    ControlFrame::Gauges(gauges) => transfer.set_peer_gauges(gauges),
                    ControlFrame::Networks(networks) => transfer.set_peer_networks(networks),
                    other => return Err(unexpected(&other)),
                },
            },
            Some(Joining { link, bond }) = joins.recv() => {
                let sent = carriers.first().map_or(0, Carrier::sent);
                if !bond && let Some(ramp) = carriers.first_mut().and_then(|main| main.ramp.as_mut()) {
                    ramp.assisted(Instant::now(), sent);
                }
                let session = link.session.clone();
                let id = bundle.add(link);
                let Some(link) = bundle.get(id) else { continue };
                tracing::info!(id, remote = %session.path().remote, bond, "one more connection");
                carriers.push(Carrier::start(&pipeline, id, link, !bond, false));
            }
            _ = ramp_ticks.tick() => {
                bundle.check();
                let now = Instant::now();
                {
                    let mut scheduler = lock(&pipeline.scheduler);
                    scheduler.measure(now);
                    if !*transfer.paused.borrow() {
                        let mut again = Vec::new();
                        if bundle.is_bonded() {
                            again = scheduler.overdue(now);
                        }
                        if pipeline.all_under_way() {
                            again.extend(scheduler.stragglers());
                            again.extend(scheduler.stalled(now));
                        }
                        drop(scheduler);
                        pipeline.send_again(again, &acked);
                    }
                }
                let mut dropped_assist = false;
                let bonded = bundle.is_bonded();
                for carrier in &mut carriers {
                    let sent = carrier.sent() + if carrier.path.id == 0 { assisting } else { 0 };
                    let Some(ramp) = &mut carrier.ramp else { continue };
                    if *transfer.paused.borrow() {
                        ramp.restart(now, sent);
                        continue;
                    }
                    match ramp.observe(now, view(transfer, &carrier.path, sent)) {
                        Some(Step::Lanes(count)) => {
                            tracing::debug!(path = carrier.path.id, count, "TCP lanes");
                            carrier.allowed.send_replace(count);
                        }
                        // A second network helps more than a second protocol.
                        Some(Step::RequestAssist) if bonded => {}
                        Some(Step::RequestAssist) => {
                            tracing::debug!("lossy network: asking for QUIC lanes as well");
                            if matches!(transfer.route, Route::Dial { .. }) {
                                node.dial_assist(transfer);
                            } else {
                                bundle.send(ControlFrame::WantAssist).await?;
                            }
                        }
                        Some(Step::DropAssist) => dropped_assist = true,
                        None => {}
                    }
                }
                if dropped_assist {
                    for carrier in carriers.iter().filter(|carrier| carrier.path.assist) {
                        carrier.allowed.send_replace(0);
                    }
                }
            }
            Some(event) = events.recv() => match event {
                Event::Hashed => last_progress = Instant::now(),
                // The receiver has everything and closes its lanes, perhaps in the
                // middle of a block that was sent twice. Its last word still comes.
                Event::Lost(path, reason) if offered_root.is_some() => {
                    tracing::debug!(path, %reason, "lanes closed at the end");
                }
                Event::Lost(path, reason) => {
                    bundle.retire(path, reason).await?;
                    release(&pipeline, &mut carriers, path, &acked);
                }
                Event::Failed(error) => return Err(error.into()),
            },
            _ = paused.changed() => {
                let now_paused = *paused.borrow_and_update();
                if let Some(frame) = pausing.say(now_paused) {
                    bundle.send(frame).await?;
                }
                last_progress = Instant::now();
            }
            _ = networks.changed() => {
                let networks = networks.borrow_and_update().clone();
                bundle.send(ControlFrame::Networks(networks)).await?;
            }
            _ = stall_check.tick() => {
                let gauges = transfer.gauges();
                if gauges != sent_gauges {
                    sent_gauges = gauges;
                    bundle.send(ControlFrame::Gauges(gauges)).await?;
                }
                let idle_ok = *transfer.paused.borrow() || offered_root.is_some();
                if !idle_ok && last_progress.elapsed() > STALL_TIMEOUT {
                    return Err(SessionEnd::Lost("no progress".into()));
                }
            }
        }
    }
}

/// Takes the lanes and blocks of a broken connection away from it.
fn release(
    pipeline: &Arc<Pipeline>,
    carriers: &mut Vec<Carrier>,
    path: PathId,
    acked: &BlockBitSet,
) {
    let was_assist = carriers
        .iter()
        .any(|carrier| carrier.path.id == path && carrier.path.assist);
    carriers.retain(|carrier| carrier.path.id != path);
    if was_assist {
        for carrier in carriers.iter_mut() {
            let sent = carrier.sent();
            if let Some(ramp) = &mut carrier.ramp {
                carrier
                    .allowed
                    .send_replace(ramp.alone(Instant::now(), sent));
            }
        }
    }
    let blocks = lock(&pipeline.scheduler).remove(path);
    tracing::debug!(path, blocks = blocks.len(), "taking blocks back");
    pipeline.send_again(blocks, acked);
}

/// Both sides may pause. Each tells the other, and neither repeats what it was
/// told.
pub(crate) struct Pausing {
    peer_knows: bool,
    changes: u32,
    heard: u32,
}

impl Pausing {
    pub async fn start(transfer: &Transfer, link: &Link) -> Result<Self, SessionEnd> {
        let paused = *transfer.paused.borrow();
        let mut pausing = Self {
            peer_knows: false,
            changes: 0,
            heard: 0,
        };
        transfer.advance(if paused {
            TransferState::Paused
        } else {
            TransferState::Transferring
        })?;
        if let Some(frame) = pausing.say(paused) {
            link.send(frame).await?;
        }
        Ok(pausing)
    }

    /// The message about a new state of this side, if the peer needs one.
    pub fn say(&mut self, paused: bool) -> Option<ControlFrame> {
        if self.peer_knows == paused {
            return None;
        }
        self.peer_knows = paused;
        self.changes += 1;
        Some(self.repeat())
    }

    pub fn repeat(&self) -> ControlFrame {
        ControlFrame::SetPaused {
            paused: self.peer_knows,
            change: self.changes,
        }
    }

    /// Returns whether this was news.
    pub fn heard(
        &mut self,
        transfer: &Transfer,
        paused: bool,
        change: u32,
    ) -> Result<bool, SessionEnd> {
        if change <= self.heard {
            return Ok(false);
        }
        self.heard = change;
        self.peer_knows = paused;
        apply_remote_pause(transfer, paused)?;
        Ok(true)
    }
}

async fn await_acceptance(
    state: &mut SendState,
    max_block_size: u32,
    wire_id: TransferId,
    link: &mut Link,
) -> Result<BlockBitSet, SessionEnd> {
    let mut accepted = false;
    loop {
        match link.recv().await? {
            ControlFrame::TransferAccept {
                transfer_id,
                block_size,
            } if transfer_id == wire_id => {
                state
                    .use_block_size(block_size, max_block_size)
                    .map_err(TransferError::from)?;
                accepted = true;
            }
            ControlFrame::BitSetSync { received } if accepted => {
                received
                    .validate(state.plan.total_blocks())
                    .map_err(TransferError::from)?;
                return Ok(received);
            }
            ControlFrame::TransferReject { reason, .. } => {
                return Err(TransferError::Rejected(reason).into());
            }
            ControlFrame::Cancel => return Err(SessionEnd::PeerCancelled),
            ControlFrame::Error { message } => {
                return Err(TransferError::Remote(message).into());
            }
            other => return Err(unexpected(&other)),
        }
    }
}

/// A pause may arrive when it no longer matters, for example while verifying.
pub(crate) fn apply_remote_pause(transfer: &Transfer, paused: bool) -> Result<(), SessionEnd> {
    match transfer.state() {
        TransferState::Transferring | TransferState::Paused => Ok(transfer.set_paused(paused)?),
        _ => Ok(()),
    }
}

pub(crate) fn unexpected(frame: &ControlFrame) -> SessionEnd {
    let name = format!("{frame:?}");
    let name = name.split([' ', '{', '(']).next().unwrap_or_default();
    TransferError::Protocol(format!("unexpected {name} message")).into()
}

pub(crate) fn set_progress(transfer: &Transfer, plan: &TransferPlan, done: &BlockBitSet) {
    let bytes = done.iter_set().map(|index| plan.content_len(index)).sum();
    transfer
        .stats
        .verified_bytes
        .store(bytes, Ordering::Relaxed);
    transfer
        .stats
        .verified_blocks
        .store(done.count(), Ordering::Relaxed);
}

/// Reads and hashes blocks into pooled slabs, ahead of the lanes.
async fn read_blocks(pipeline: Arc<Pipeline>, ready: mpsc::Sender<ReadyBlock>) {
    let mut paused = pipeline.transfer.paused.subscribe();
    loop {
        unpaused(&mut paused).await;
        let job = pipeline.queue.next().await;
        if *paused.borrow() {
            pipeline.queue.push_front(job);
            continue;
        }
        let (Job::Send { index, .. } | Job::HashOnly { index }) = job;
        match load_block(&pipeline, job).await {
            Ok((payload, digest, compressed)) => {
                lock(&pipeline.ledger).record(index, digest);
                let sent = match job {
                    Job::Send { retransmit, .. } => ready
                        .send(ReadyBlock {
                            index,
                            retransmit,
                            digest,
                            payload,
                            compressed,
                        })
                        .await
                        .is_ok(),
                    Job::HashOnly { .. } => {
                        drop(payload);
                        pipeline.events.send(Event::Hashed).await.is_ok()
                    }
                };
                if !sent {
                    return;
                }
            }
            Err(error) => {
                let _ = pipeline.events.send(Event::Failed(error)).await;
                return;
            }
        }
    }
}

async fn load_block(
    pipeline: &Arc<Pipeline>,
    job: Job,
) -> Result<(Slab, Digest, bool), TransferError> {
    let (Job::Send { index, .. } | Job::HashOnly { index }) = job;
    let block = pipeline.plan.block(index)?;
    let compress = matches!(job, Job::Send { .. }) && pipeline.may_shrink(&block.layout);
    let mut slab = pipeline
        .node
        .pool
        .acquire(block.payload_len as usize)
        .await?;
    let context = pipeline.clone();
    let loaded = pipeline.node.io.run(move || {
        let busy = context.transfer.stats.disk.start();
        context
            .source
            .read_block(&context.plan, index, slab.as_mut())?;
        busy.moved(slab.len() as u64);
        let digest = hash_block(slab.as_ref());
        #[cfg(feature = "fault-injection")]
        context.node.maybe_corrupt(index, slab.as_mut());
        let compressed = compress && context.node.compressor.shrink(&mut slab);
        if compress
            && !compressed
            && let BlockLayout::File { file_id, .. } = block.layout
        {
            lock(&context.incompressible).insert(file_id);
        }
        Ok::<_, StorageError>((slab, digest, compressed))
    });
    Ok(loaded.await?)
}

impl Pipeline {
    /// Whether compressing this block might be worth a try.
    fn may_shrink(&self, layout: &BlockLayout) -> bool {
        let manifest = self.source.manifest();
        let packed = |file_id: u32| {
            let file = manifest.files.get(file_id as usize);
            file.is_none_or(|file| is_packed(&file.path))
        };
        manifest.content != ContentKind::SpeedTest
            && match layout {
                BlockLayout::File { file_id, .. } => {
                    !lock(&self.incompressible).contains(file_id) && !packed(*file_id)
                }
                BlockLayout::Bundle { file_ids } => !file_ids.iter().all(|id| packed(*id)),
            }
    }

    /// Whether no block is left that a lane could take.
    fn all_under_way(&self) -> bool {
        // An idle lane holds the lock while it waits for a block, so there is none.
        lock(&self.queue.jobs).is_empty()
            && self.ready.try_lock().map_or(true, |ready| ready.is_empty())
    }

    /// Lets other lanes send blocks that are stuck or lost.
    fn send_again(&self, blocks: Vec<u32>, acked: &BlockBitSet) {
        for index in blocks.into_iter().rev() {
            if !acked.contains(index) {
                self.queue.push_front(Job::Send {
                    index,
                    retransmit: false,
                });
            }
        }
    }
}

/// What the lane controller needs to know.
fn view(transfer: &Transfer, path: &Path, bytes: u64) -> View {
    let health = lock(&path.health);
    let sent: u64 = health.values().map(|lane| lane.sent_bytes).sum();
    let resent: u64 = health.values().map(|lane| lane.resent_bytes).sum();
    if path.id == 0 {
        let stats = &transfer.stats;
        stats.tcp_sent.store(sent, Ordering::Relaxed);
        stats.tcp_resent.store(resent, Ordering::Relaxed);
    }
    View {
        bytes,
        rtt: health.values().map(|lane| lane.rtt).min(),
        sent,
        resent,
    }
}

/// Starts a worker on every lane the session provides, up to `max`. Ends, and
/// takes the workers with it, when the session of the transfer ends.
async fn run_lanes(
    pipeline: Arc<Pipeline>,
    path: Arc<Path>,
    session: Arc<dyn TransportSession>,
    allowed: watch::Receiver<usize>,
    max: usize,
) {
    let mut workers = JoinSet::new();
    while workers.len() < max {
        match session.next_send_lane().await {
            Ok(Some(lane)) => {
                let position = workers.len();
                workers.spawn(drive_lane(
                    pipeline.clone(),
                    path.clone(),
                    lane,
                    position,
                    allowed.clone(),
                ));
            }
            Ok(None) => break,
            Err(error) => {
                let lost = Event::Lost(path.id, error.to_string());
                let _ = pipeline.events.send(lost).await;
                return;
            }
        }
    }
    if workers.is_empty() {
        let lost = Event::Lost(path.id, "no data lane could be opened".into());
        let _ = pipeline.events.send(lost).await;
    }
    while workers.join_next().await.is_some() {}
}

/// Counts a working lane until it is dropped.
struct Working<'a>(&'a AtomicU32);

impl<'a> Working<'a> {
    fn on(counter: &'a AtomicU32) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for Working<'_> {
    fn drop(&mut self) {
        // The end of the session has set it to zero already.
        let _ = self
            .0
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                count.checked_sub(1)
            });
    }
}

/// Pulls whichever block is ready next, so a slow lane never holds up others.
/// Works only while `position` is among the allowed lanes.
async fn drive_lane(
    pipeline: Arc<Pipeline>,
    path: Arc<Path>,
    mut lane: LaneTx,
    position: usize,
    mut allowed: watch::Receiver<usize>,
) {
    let paused = pipeline.transfer.paused.subscribe();
    let stats = &pipeline.transfer.stats;
    let block_size = u64::from(pipeline.plan.block_size());
    let mut mine: VecDeque<u32> = VecDeque::new();
    loop {
        if allowed.wait_for(|count| position < *count).await.is_err() {
            return;
        }
        let _working = Working::on(if path.assist {
            &stats.assist_lanes
        } else {
            &stats.lanes
        });
        while position < *allowed.borrow() {
            if !lock(&pipeline.scheduler).is_worth(path.id, block_size) {
                tokio::time::sleep(UNWANTED).await;
                continue;
            }
            let waiting = Instant::now();
            let block = {
                let mut ready = pipeline.ready.lock().await;
                let Some(block) = ready.recv().await else {
                    return;
                };
                // Before anything else can interrupt this lane.
                let bytes = pipeline.plan.content_len(block.index);
                lock(&pipeline.scheduler).assign(path.id, block.index, bytes, Instant::now());
                block
            };
            stats
                .starved_us
                .fetch_add(waiting.elapsed().as_micros() as u64, Ordering::Relaxed);
            if *paused.borrow() {
                // Give the slab back while paused; the block is read again later.
                lock(&pipeline.scheduler).give_back(path.id, block.index);
                pipeline.queue.push_front(Job::Send {
                    index: block.index,
                    retransmit: block.retransmit,
                });
                continue;
            }
            if mine.contains(&block.index) && !block.retransmit && *allowed.borrow() > 1 {
                // The first copy is stuck in this very lane. Another must help.
                lock(&pipeline.scheduler).give_back(path.id, block.index);
                pipeline.queue.push_front(Job::Send {
                    index: block.index,
                    retransmit: false,
                });
                tokio::time::sleep(UNWANTED).await;
                continue;
            }
            mine.push_back(block.index);
            if mine.len() > LANE_MEMORY {
                mine.pop_front();
            }
            let Ok(desc) = pipeline.plan.block(block.index) else {
                return;
            };
            #[cfg(feature = "fault-injection")]
            pipeline.node.maybe_stall(block.index).await;
            let mut header = DataHeader::for_block(&desc, block.retransmit);
            if block.compressed {
                header = header.compressed();
            }
            let on_wire = block.payload.len() as u64;
            let payload = Bytes::from_owner(block.payload);
            if let Err(error) = lane.send_block(&header, payload, &block.digest).await {
                let lost = Event::Lost(path.id, error.to_string());
                let _ = pipeline.events.send(lost).await;
                return;
            }
            let bytes = u64::from(desc.payload_len);
            path.sent.fetch_add(bytes, Ordering::Relaxed);
            stats.wire_bytes.fetch_add(bytes, Ordering::Relaxed);
            stats.socket_bytes.fetch_add(on_wire, Ordering::Relaxed);
            if let Some(health) = lane.tcp_health() {
                lock(&path.health).insert(position, health);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::watch;

    #[tokio::test]
    async fn queue_wakes_waiting_readers() {
        let queue = Arc::new(Queue::default());
        let waiting = tokio::spawn({
            let queue = queue.clone();
            async move { queue.next().await }
        });
        tokio::task::yield_now().await;
        let job = Job::Send {
            index: 4,
            retransmit: true,
        };
        queue.push_front(job);
        assert_eq!(waiting.await.ok(), Some(job));
    }

    #[tokio::test]
    async fn gate_opens_on_resume() {
        let (tx, mut rx) = watch::channel(true);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), unpaused(&mut rx))
                .await
                .is_err()
        );
        tx.send_replace(false);
        unpaused(&mut rx).await;
    }
}
