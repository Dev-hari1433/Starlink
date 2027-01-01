use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, atomic::Ordering},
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

use crate::{
    TransferError, TransferState,
    compress::is_packed,
    link::Link,
    node::Inner,
    ramp::{CABLE_LANES, Ramp, Step, View},
    transfer::{Route, SessionEnd, Transfer, lock, unpaused},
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
    Lost(String),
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
    events: mpsc::Sender<Event>,
    /// Files that turned out not to shrink.
    incompressible: Mutex<HashSet<u32>>,
    /// What each TCP lane's socket reports.
    health: Mutex<HashMap<usize, TcpHealth>>,
}

/// Sends everything the receiver is missing over one connection.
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

    if *transfer.paused.borrow() {
        transfer.advance(TransferState::Paused)?;
        link.send(ControlFrame::Pause).await?;
    } else {
        transfer.advance(TransferState::Transferring)?;
    }

    let over_tcp = link.session.path().kind == TransportKind::LanTcp;
    let max_lanes = node.lanes();
    // The same amount of data read ahead, whatever the block size. More than
    // the fastest case needs would only push useful data out of the CPU's cache.
    let readers = (max_lanes.min(CABLE_LANES) + EXTRA_READERS)
        * if plan.block_size() < LARGE_BLOCK {
            2
        } else {
            1
        };
    let (ready_tx, ready_rx) = mpsc::channel(readers);
    let (event_tx, mut events) = mpsc::channel(64);
    let pipeline = Arc::new(Pipeline {
        node: node.clone(),
        transfer: transfer.clone(),
        source: state.source.clone(),
        plan: plan.clone(),
        ledger: state.ledger.clone(),
        queue: Queue::default(),
        ready: AsyncMutex::new(ready_rx),
        events: event_tx,
        incompressible: Mutex::default(),
        health: Mutex::default(),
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
    let may_assist = over_tcp && node.mode() == TransportMode::Auto;
    let mut ramp = over_tcp.then(|| Ramp::new(Instant::now(), max_lanes, may_assist));
    let lanes = watch::Sender::new(ramp.as_ref().map_or(max_lanes, Ramp::lanes));
    let assist_lanes = watch::Sender::new(0);
    tasks.spawn(run_lanes(
        pipeline.clone(),
        link.session.clone(),
        lanes.subscribe(),
        max_lanes,
        false,
    ));
    let mut assist_links = Vec::new();
    let mut assists = transfer.assists.1.lock().await;
    let mut ramp_ticks = tokio::time::interval(RAMP_INTERVAL);
    ramp_ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let mut paused = transfer.paused.subscribe();
    let mut peer_knows_paused = *paused.borrow_and_update();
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
                link.send(ControlFrame::Complete { root }).await?;
                offered_root = Some(root);
            }
        }
        tokio::select! {
            frame = link.recv() => match frame? {
                ControlFrame::BlockAck { indices } => {
                    for index in indices {
                        if acked.insert(index) {
                            transfer.stats.verified_blocks.fetch_add(1, Ordering::Relaxed);
                            transfer
                                .stats
                                .verified_bytes
                                .fetch_add(plan.content_len(index), Ordering::Relaxed);
                        }
                    }
                    last_progress = Instant::now();
                }
                ControlFrame::BlockResendRequest { block_index } => {
                    plan.block(block_index).map_err(TransferError::from)?;
                    resends += 1;
                    transfer.stats.corrupt_blocks.fetch_add(1, Ordering::Relaxed);
                    if resends > MAX_RESENDS {
                        return Err(TransferError::Integrity("too many damaged blocks".into()).into());
                    }
                    transfer.stats.resent_blocks.fetch_add(1, Ordering::Relaxed);
                    pipeline.queue.push_front(Job::Send { index: block_index, retransmit: true });
                }
                ControlFrame::BitSetSync { received } => {
                    received
                        .validate(plan.total_blocks())
                        .map_err(TransferError::from)?;
                    for index in received.iter_set() {
                        acked.insert(index);
                    }
                    set_progress(transfer, &plan, &acked);
                }
                ControlFrame::Pause => {
                    peer_knows_paused = true;
                    apply_remote_pause(transfer, true)?;
                }
                ControlFrame::Resume => {
                    peer_knows_paused = false;
                    apply_remote_pause(transfer, false)?;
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
                other => return Err(unexpected(&other)),
            },
            Some(assist) = assists.recv() => {
                if let Some(ramp) = &mut ramp {
                    let sent = transfer.stats.wire_bytes.load(Ordering::Relaxed);
                    ramp.assisted(Instant::now(), sent);
                }
                assist_lanes.send_replace(MAX_QUIC_LANES);
                tasks.spawn(run_lanes(
                    pipeline.clone(),
                    assist.session.clone(),
                    assist_lanes.subscribe(),
                    MAX_QUIC_LANES,
                    true,
                ));
                assist_links.push(assist);
            }
            _ = ramp_ticks.tick(), if ramp.is_some() => {
                let Some(ramp) = &mut ramp else { continue };
                let sent = transfer.stats.wire_bytes.load(Ordering::Relaxed);
                if *transfer.paused.borrow() {
                    ramp.restart(Instant::now(), sent);
                    continue;
                }
                match ramp.observe(Instant::now(), pipeline.view(sent)) {
                    Some(Step::Lanes(count)) => {
                        tracing::debug!(count, "TCP lanes");
                        lanes.send_replace(count);
                    }
                    Some(Step::RequestAssist) => {
                        tracing::debug!("lossy network: asking for QUIC lanes as well");
                        if matches!(transfer.route, Route::Dial { .. }) {
                            node.dial_assist(transfer);
                        } else {
                            link.send(ControlFrame::WantAssist).await?;
                        }
                    }
                    Some(Step::DropAssist) => {
                        assist_lanes.send_replace(0);
                    }
                    None => {}
                }
            }
            Some(event) = events.recv() => match event {
                Event::Hashed => last_progress = Instant::now(),
                Event::Lost(reason) => return Err(SessionEnd::Lost(reason)),
                Event::Failed(error) => return Err(error.into()),
            },
            _ = paused.changed() => {
                let now_paused = *paused.borrow_and_update();
                if now_paused != peer_knows_paused {
                    peer_knows_paused = now_paused;
                    link.send(if now_paused { ControlFrame::Pause } else { ControlFrame::Resume })
                        .await?;
                }
                last_progress = Instant::now();
            }
            _ = stall_check.tick() => {
                let gauges = transfer.gauges();
                if gauges != sent_gauges {
                    sent_gauges = gauges;
                    link.send(ControlFrame::Gauges(gauges)).await?;
                }
                let idle_ok = *transfer.paused.borrow() || offered_root.is_some();
                if !idle_ok && last_progress.elapsed() > STALL_TIMEOUT {
                    return Err(SessionEnd::Lost("no progress".into()));
                }
            }
        }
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

    /// What the lane controller needs to know.
    fn view(&self, bytes: u64) -> View {
        let health = lock(&self.health);
        let sent: u64 = health.values().map(|lane| lane.sent_bytes).sum();
        let resent: u64 = health.values().map(|lane| lane.resent_bytes).sum();
        let stats = &self.transfer.stats;
        stats.tcp_sent.store(sent, Ordering::Relaxed);
        stats.tcp_resent.store(resent, Ordering::Relaxed);
        View {
            bytes,
            rtt: health.values().map(|lane| lane.rtt).min(),
            loss: resent as f64 / sent.max(1) as f64,
        }
    }
}

/// Starts a worker on every lane the session provides, up to `max`. Ends, and
/// takes the workers with it, when the session of the transfer ends.
async fn run_lanes(
    pipeline: Arc<Pipeline>,
    session: Arc<dyn TransportSession>,
    allowed: watch::Receiver<usize>,
    max: usize,
    assist: bool,
) {
    let mut workers = JoinSet::new();
    while workers.len() < max {
        match session.next_send_lane().await {
            Ok(Some(lane)) => {
                let position = workers.len();
                workers.spawn(drive_lane(
                    pipeline.clone(),
                    lane,
                    position,
                    allowed.clone(),
                    assist,
                ));
            }
            Ok(None) => break,
            Err(error) => {
                let _ = pipeline.events.send(Event::Lost(error.to_string())).await;
                return;
            }
        }
    }
    if workers.is_empty() {
        let reason = Event::Lost("no data lane could be opened".into());
        let _ = pipeline.events.send(reason).await;
    }
    while workers.join_next().await.is_some() {}
}

/// Pulls whichever block is ready next, so a slow lane never holds up others.
/// Works only while `position` is among the allowed lanes.
async fn drive_lane(
    pipeline: Arc<Pipeline>,
    mut lane: LaneTx,
    position: usize,
    mut allowed: watch::Receiver<usize>,
    assist: bool,
) {
    let paused = pipeline.transfer.paused.subscribe();
    let stats = &pipeline.transfer.stats;
    let counter = if assist {
        &stats.assist_lanes
    } else {
        &stats.lanes
    };
    loop {
        if allowed.wait_for(|count| position < *count).await.is_err() {
            return;
        }
        counter.fetch_add(1, Ordering::Relaxed);
        while position < *allowed.borrow() {
            let waiting = Instant::now();
            let Some(block) = pipeline.ready.lock().await.recv().await else {
                return;
            };
            stats
                .starved_us
                .fetch_add(waiting.elapsed().as_micros() as u64, Ordering::Relaxed);
            if *paused.borrow() {
                // Give the slab back while paused; the block is read again later.
                pipeline.queue.push_front(Job::Send {
                    index: block.index,
                    retransmit: block.retransmit,
                });
                continue;
            }
            let Ok(desc) = pipeline.plan.block(block.index) else {
                return;
            };
            let mut header = DataHeader::for_block(&desc, block.retransmit);
            if block.compressed {
                header = header.compressed();
            }
            let on_wire = block.payload.len() as u64;
            let payload = Bytes::from_owner(block.payload);
            if let Err(error) = lane.send_block(&header, payload, &block.digest).await {
                let _ = pipeline.events.send(Event::Lost(error.to_string())).await;
                return;
            }
            stats
                .wire_bytes
                .fetch_add(u64::from(desc.payload_len), Ordering::Relaxed);
            stats.socket_bytes.fetch_add(on_wire, Ordering::Relaxed);
            if let Some(health) = lane.tcp_health() {
                lock(&pipeline.health).insert(position, health);
            }
        }
        counter.fetch_sub(1, Ordering::Relaxed);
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
