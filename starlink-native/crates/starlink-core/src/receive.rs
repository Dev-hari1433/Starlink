use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use starlink_protocol::{
    BlockBitSet, ContentKind, ControlFrame, Digest, DigestLedger, Manifest, PeerAuth,
    ProtocolError, TransferId, TransferPlan, control::Gauges, hash_block,
};
use starlink_storage::{Allocation, BlockSink, DiskSink, IncomingRecord, Slab, StorageError};
use starlink_transport::{LaneRx, TransportError};
use tokio::sync::mpsc;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    AcceptPolicy, NodeEvent, TransferError, TransferState,
    bonding::{Bundle, Heard, PathId},
    link::Link,
    node::Inner,
    reorder::Reorder,
    send::{GAUGES_INTERVAL, MAX_RESENDS, Pausing, STALL_TIMEOUT, set_progress, unexpected},
    transfer::{Joining, PREVIEW_FILES, Question, Route, SessionEnd, Transfer, lock},
};

/// Save a checkpoint after this many bytes or this much time. What the last
/// one misses after a crash is merely sent again.
const CHECKPOINT_BYTES: u64 = 128 * 1024 * 1024;
const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(5);
/// Fast networks must not turn the byte limit into constant commits.
const CHECKPOINT_PAUSE: Duration = Duration::from_secs(3);
/// How long the in-order writer waits for a missing block when nothing else
/// arrives, for example because the transfer was paused.
const GAP_PATIENCE: Duration = Duration::from_millis(100);
/// Largest speed test that a device takes part in without asking.
const MAX_SPEED_TEST: u64 = 1024 * 1024 * 1024;

enum Event {
    Written {
        index: u32,
        digest: Digest,
    },
    Corrupt {
        index: u32,
    },
    /// A block that was there already came again.
    Repeated {
        index: u32,
    },
    Committed(Result<(), Vec<(u32, Digest)>>),
    Lost(PathId, String),
    Failed(TransferError),
}

/// Receiver state that survives reconnects.
pub(crate) struct ReceiveState {
    wire_id: TransferId,
    manifest: Arc<Manifest>,
    plan: Arc<TransferPlan>,
    sink: Arc<BlockSink>,
    received: BlockBitSet,
    ledger: DigestLedger,
    /// Digests not yet in the checkpoint database.
    uncommitted: Vec<(u32, Digest)>,
    uncommitted_bytes: u64,
    last_commit: Instant,
    committing: bool,
    /// Written data may still be in the page cache only.
    unsynced: bool,
    events_tx: mpsc::UnboundedSender<Event>,
    /// Unbounded, but every producer holds a pool slab, so at most a pool's
    /// worth of events is ever queued.
    events: mpsc::UnboundedReceiver<Event>,
    /// Lanes and disk jobs; must be idle before files are renamed or removed.
    jobs: TaskTracker,
}

impl ReceiveState {
    fn new(
        wire_id: TransferId,
        manifest: Arc<Manifest>,
        plan: Arc<TransferPlan>,
        sink: BlockSink,
        received: BlockBitSet,
        ledger: DigestLedger,
    ) -> Self {
        let (events_tx, events) = mpsc::unbounded_channel();
        let jobs = TaskTracker::new();
        Self {
            wire_id,
            manifest,
            plan,
            sink: Arc::new(sink),
            received,
            ledger,
            uncommitted: Vec::new(),
            uncommitted_bytes: 0,
            last_commit: Instant::now(),
            committing: false,
            unsynced: false,
            events_tx,
            events,
            jobs,
        }
    }

    fn record(&mut self, index: u32, digest: Digest) -> bool {
        self.ledger.record(index, digest);
        let fresh = self.received.insert(index);
        if fresh {
            self.unsynced = true;
            self.uncommitted.push((index, digest));
            self.uncommitted_bytes += self.plan.content_len(index);
        }
        fresh
    }

    /// Waits for all lanes and disk jobs of the ended session and keeps what
    /// they managed to write.
    pub async fn settle(&mut self) {
        self.jobs.close();
        self.jobs.wait().await;
        self.jobs.reopen();
        while let Ok(event) = self.events.try_recv() {
            match event {
                Event::Written { index, digest } => {
                    self.record(index, digest);
                }
                Event::Committed(result) => self.committed(result),
                Event::Corrupt { .. }
                | Event::Repeated { .. }
                | Event::Lost(..)
                | Event::Failed(_) => {}
            }
        }
    }

    fn committed(&mut self, result: Result<(), Vec<(u32, Digest)>>) {
        self.committing = false;
        if let Err(mut digests) = result {
            // Keep them for the next attempt.
            self.uncommitted.append(&mut digests);
        }
    }

    fn commit_due(&self) -> bool {
        let waited = self.last_commit.elapsed();
        !self.uncommitted.is_empty()
            && (waited >= CHECKPOINT_INTERVAL
                || (self.uncommitted_bytes >= CHECKPOINT_BYTES && waited >= CHECKPOINT_PAUSE))
    }

    /// Starts a background commit unless one is running. Only `durable` ones,
    /// made while nothing arrives, also push the files to the device.
    ///
    /// Without that, a power loss may leave the checkpoint ahead of the files.
    /// That is safe: whoever resumes hashes every block on disk first.
    fn commit(&mut self, node: &Arc<Inner>, durable: bool) {
        let sync = durable && self.unsynced;
        if self.committing
            || (self.uncommitted.is_empty() && !sync)
            || matches!(*self.sink, BlockSink::Discard)
        {
            return;
        }
        if sync {
            self.unsynced = false;
        }
        self.committing = true;
        self.last_commit = Instant::now();
        self.uncommitted_bytes = 0;
        let digests = std::mem::take(&mut self.uncommitted);
        let received = self.received.clone();
        let (store, sink, id) = (node.store.clone(), self.sink.clone(), self.wire_id);
        let events = self.events_tx.clone();
        self.jobs.spawn_blocking(move || {
            let synced = match &*sink {
                BlockSink::Disk(disk) if sync => disk.sync_open(),
                BlockSink::Disk(_) | BlockSink::Discard => Ok(()),
            };
            let result = synced.and_then(|()| store.commit_progress(id, &received, &digests));
            let _ = events.send(Event::Committed(result.map_err(|error| {
                tracing::warn!(%error, "checkpoint commit failed");
                digests
            })));
        });
    }

    /// Commits whatever is pending and waits for it.
    pub async fn flush(&mut self, node: &Arc<Inner>) {
        self.settle().await;
        self.commit(node, false);
        self.settle().await;
    }

    /// Removes part files and the checkpoint. Call `settle` first.
    pub async fn discard(&self, node: &Arc<Inner>) {
        if matches!(*self.sink, BlockSink::Discard) {
            return;
        }
        let (store, sink, id) = (node.store.clone(), self.sink.clone(), self.wire_id);
        let cleaned = node
            .io
            .run(move || {
                // If the process dies here, the next start finishes the job.
                store.mark_cancelled(id)?;
                if let BlockSink::Disk(disk) = &*sink {
                    disk.discard();
                }
                store.remove_incoming(id)
            })
            .await;
        if let Err(error) = cleaned {
            tracing::warn!(%error, "cleanup is incomplete and will be repeated at start-up");
        }
    }
}

/// Receives everything still missing over one connection.
pub(crate) async fn run(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    slot: &mut Option<ReceiveState>,
    link: &mut Link,
) -> SessionEnd {
    match session(node, transfer, slot, link).await {
        Ok(end) | Err(end) => end,
    }
}

async fn session(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    slot: &mut Option<ReceiveState>,
    link: &mut Link,
) -> Result<SessionEnd, SessionEnd> {
    let (wire_id, manifest, max_block_size) = match link.recv().await? {
        ControlFrame::TransferOffer {
            transfer_id,
            manifest,
            max_block_size,
        } => (transfer_id, manifest, max_block_size),
        ControlFrame::Cancel => return Ok(SessionEnd::PeerCancelled),
        ControlFrame::Error { message } => return Err(TransferError::Remote(message).into()),
        other => return Err(unexpected(&other)),
    };
    {
        let mut known = crate::transfer::lock(&transfer.wire_id);
        if known.is_some_and(|known| known != wire_id) {
            return Err(TransferError::Protocol("transfer id changed".into()).into());
        }
        *known = Some(wire_id);
    }
    let state = match slot {
        Some(state) if *state.manifest == manifest => state,
        Some(_) => return Err(TransferError::Protocol("manifest changed".into()).into()),
        None => {
            if transfer.state() != TransferState::Reconnecting {
                transfer.advance(TransferState::Offering)?;
            }
            slot.insert(prepare(node, transfer, wire_id, manifest, max_block_size, link).await?)
        }
    };
    set_progress(transfer, &state.plan, &state.received);
    transfer.note_resumed();
    let block_size = state.plan.block_size();
    if block_size > max_block_size {
        return Err(TransferError::Protocol("block size changed".into()).into());
    }
    transfer
        .stats
        .block_size
        .store(block_size, Ordering::Relaxed);
    link.send(ControlFrame::TransferAccept {
        transfer_id: wire_id,
        block_size,
    })
    .await?;
    link.send(ControlFrame::BitSetSync {
        received: state.received.clone(),
    })
    .await?;
    let pausing = Pausing::start(transfer, link).await?;
    let root = receive_blocks(node, transfer, state, link, pausing).await?;
    finalize(node, transfer, state, link, root).await
}

/// Decides about a new offer, or picks up its checkpoint.
async fn prepare(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    wire_id: TransferId,
    manifest: Manifest,
    max_block_size: u32,
    link: &mut Link,
) -> Result<ReceiveState, SessionEnd> {
    let peer = link.peer.clone();
    let manifest = Arc::new(manifest);
    let speed_test = manifest.content == ContentKind::SpeedTest;
    if speed_test && manifest.total_bytes() > MAX_SPEED_TEST {
        return Err(TransferError::Protocol("speed test is too large".into()).into());
    }
    let resumed = if node.config.discard_received || speed_test {
        None
    } else {
        load_checkpoint(node, wire_id, &peer, &manifest).await?
    };
    let block_size = match &resumed {
        Some(state) => state.plan.block_size(),
        None => max_block_size.min(node.config.profile.memory().block_size()),
    };
    let plan = TransferPlan::new(&manifest, block_size).map_err(TransferError::from)?;
    let plan = Arc::new(plan);
    transfer.set_manifest(manifest.clone());
    let stats = &transfer.stats;
    stats
        .total_bytes
        .store(plan.total_bytes(), Ordering::Relaxed);
    stats
        .total_blocks
        .store(plan.total_blocks(), Ordering::Relaxed);
    stats
        .file_count
        .store(manifest.files.len() as u32, Ordering::Relaxed);

    if let Some(state) = resumed {
        return Ok(state);
    }
    let asks = match node.config.accept {
        // Whoever entered the ticket or code already asked for these files.
        _ if matches!(transfer.route, Route::Dial { .. }) => false,
        _ if transfer.invited.load(Ordering::Relaxed) => false,
        // Nothing is stored, and both devices know each other by now.
        _ if speed_test => false,
        AcceptPolicy::Ask => true,
        AcceptPolicy::AcceptTrusted => !node.is_trusted(peer.device_id, None).await,
        AcceptPolicy::AcceptAll => false,
    };
    if asks {
        transfer.set_question(Some(Question::AcceptOffer));
        transfer.emit(NodeEvent::OfferReceived {
            transfer_id: transfer.id.clone(),
            peer_id: peer.device_id.to_string(),
            peer_name: peer.device_name.clone(),
            file_count: manifest.files.len() as u32,
            total_bytes: plan.total_bytes(),
            preview: manifest
                .files
                .iter()
                .take(PREVIEW_FILES)
                .map(|file| file.path.clone())
                .collect(),
        });
        let mut decision = transfer.offer_decision.subscribe();
        let decided = link
            .wait_for(async { decision.wait_for(Option::is_some).await.map(|value| *value) })
            .await?;
        transfer.set_question(None);
        match decided {
            None => return Err(SessionEnd::PeerCancelled),
            Some(Ok(Some(true))) => {}
            Some(_) => {
                let _ = link
                    .send(ControlFrame::TransferReject {
                        transfer_id: wire_id,
                        reason: "declined by the user".into(),
                    })
                    .await;
                return Err(SessionEnd::Cancelled);
            }
        }
    }
    let total = plan.total_blocks();
    let sink = if node.config.discard_received || speed_test {
        BlockSink::Discard
    } else {
        let (manifest, plan) = (manifest.clone(), plan.clone());
        let (store, out_dir) = (node.store.clone(), node.download_dir());
        let allocation = if node.config.profile.writes_in_order() {
            Allocation::Append
        } else {
            Allocation::Reserve
        };
        node.io
            .run(move || {
                let record_manifest = manifest.as_ref().clone();
                DiskSink::create(manifest, plan, &out_dir, allocation, |layout| {
                    let record = IncomingRecord {
                        peer_id: peer.device_id,
                        peer_name: peer.device_name,
                        manifest: record_manifest,
                        layout: layout.clone(),
                        block_size,
                        cancelled: false,
                    };
                    store.insert_incoming(wire_id, &record, total)
                })
                .map(|sink| BlockSink::Disk(Box::new(sink)))
                .inspect_err(|_| {
                    let _ = store.remove_incoming(wire_id);
                })
            })
            .await
            .map_err(TransferError::from)?
    };
    Ok(ReceiveState::new(
        wire_id,
        manifest,
        plan,
        sink,
        BlockBitSet::new(total),
        DigestLedger::new(total),
    ))
}

async fn load_checkpoint(
    node: &Arc<Inner>,
    wire_id: TransferId,
    peer: &PeerAuth,
    manifest: &Arc<Manifest>,
) -> Result<Option<ReceiveState>, SessionEnd> {
    let store = node.store.clone();
    let loaded = node
        .io
        .run(move || store.load_incoming(wire_id))
        .await
        .map_err(TransferError::from)?;
    let Some(checkpoint) = loaded else {
        return Ok(None);
    };
    if checkpoint.record.peer_id != peer.device_id || checkpoint.record.manifest != **manifest {
        return Err(TransferError::Protocol("transfer id is already in use".into()).into());
    }
    let block_size = checkpoint.record.block_size;
    let plan = TransferPlan::new(manifest, block_size).map_err(TransferError::from)?;
    let plan = Arc::new(plan);
    let mut slab = node
        .pool
        .acquire(block_size as usize)
        .await
        .map_err(TransferError::from)?;
    let (manifest_ref, plan_ref) = (manifest.clone(), plan.clone());
    let (sink, received, digests) = node
        .io
        .run(move || {
            let sink = DiskSink::reopen(manifest_ref, plan_ref, checkpoint.record.layout);
            let mut received = checkpoint.received;
            // Trust, but verify: nothing on disk is believed without its hash.
            sink.audit(&mut received, &checkpoint.digests, slab.as_mut())?;
            Ok::<_, StorageError>((sink, received, checkpoint.digests))
        })
        .await
        .map_err(TransferError::from)?;
    let mut ledger = DigestLedger::new(plan.total_blocks());
    for index in received.iter_set() {
        if let Some(digest) = digests.get(index) {
            ledger.record(index, digest);
        }
    }
    tracing::info!(
        have = received.count(),
        total = plan.total_blocks(),
        "resuming from checkpoint"
    );
    Ok(Some(ReceiveState::new(
        wire_id,
        manifest.clone(),
        plan.clone(),
        BlockSink::Disk(Box::new(sink)),
        received,
        ledger,
    )))
}

/// How long the receiver stays silent while parts of a block arrive.
const SIGN_OF_LIFE: Duration = Duration::from_secs(5);

/// Runs until every block is verified and the sender has announced its root.
async fn receive_blocks(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &mut ReceiveState,
    link: &mut Link,
    mut pausing: Pausing,
) -> Result<Digest, SessionEnd> {
    let stop = CancellationToken::new();
    let _stop_lanes = stop.clone().drop_guard();
    let have = Arc::new(Mutex::new(state.received.clone()));
    let context = LaneContext {
        node: node.clone(),
        transfer: transfer.clone(),
        plan: state.plan.clone(),
        sink: state.sink.clone(),
        events: state.events_tx.clone(),
        jobs: state.jobs.clone(),
        have: have.clone(),
        in_order: spawn_writer(node, transfer, state),
    };
    // Lanes of a connection end with its token.
    let mut carriers = HashMap::new();
    let start = |path: PathId, link: &Link, assist: bool| {
        let ended = stop.child_token();
        spawn_lanes(&context, path, link, &ended, assist);
        ended
    };
    carriers.insert(0, start(0, link, false));
    let mut bundle = Bundle::new(link, transfer.clone());
    let mut joins = transfer.joins.1.lock().await;
    let mut networks = node.networks.subscribe();
    networks.mark_changed();
    let mut paused = transfer.paused.subscribe();
    paused.borrow_and_update();
    let mut last_progress = Instant::now();
    let mut last_ack = Instant::now();
    let mut arrived = bundle.arrived();
    let mut ticks = tokio::time::interval(Duration::from_millis(250));
    let mut damaged = 0u32;
    // Damaged blocks that did not come again yet.
    let mut wanted = HashSet::new();
    let (mut sent_gauges, mut last_gauges) = (Gauges::default(), Instant::now());
    let mut root = None;
    loop {
        if let Some(root) = root
            && state.received.is_complete()
        {
            return Ok(root);
        }
        if bundle.take_moved() {
            // What was said last may be lost with the old connection.
            bundle.send(pausing.repeat()).await?;
            bundle
                .send(ControlFrame::BitSetSync {
                    received: state.received.clone(),
                })
                .await?;
            for index in &wanted {
                bundle
                    .send(ControlFrame::BlockResendRequest {
                        block_index: *index,
                    })
                    .await?;
            }
            networks.mark_changed();
        }
        tokio::select! {
            Some(event) = state.events.recv() => {
                let mut acks = Vec::new();
                let mut next = Some(event);
                while let Some(event) = next {
                    match event {
                        Event::Written { index, digest } => {
                            if state.record(index, digest) {
                                let bytes = state.plan.content_len(index);
                                transfer.stats.verified_blocks.fetch_add(1, Ordering::Relaxed);
                                transfer.stats.verified_bytes.fetch_add(bytes, Ordering::Relaxed);
                                lock(&have).insert(index);
                                wanted.remove(&index);
                            }
                            acks.push(index);
                        }
                        Event::Repeated { index } => acks.push(index),
                        Event::Corrupt { index } => {
                            tracing::warn!(index, "damaged block, requesting it again");
                            transfer.stats.corrupt_blocks.fetch_add(1, Ordering::Relaxed);
                            damaged += 1;
                            if damaged > MAX_RESENDS {
                                return Err(TransferError::Integrity(
                                    "too many damaged blocks".into(),
                                ).into());
                            }
                            wanted.insert(index);
                            bundle.send(ControlFrame::BlockResendRequest { block_index: index })
                                .await?;
                        }
                        Event::Committed(result) => state.committed(result),
                        Event::Lost(path, reason) => {
                            bundle.retire(path, reason).await?;
                            if let Some(ended) = carriers.remove(&path) {
                                ended.cancel();
                            }
                        }
                        Event::Failed(error) => return Err(error.into()),
                    }
                    next = state.events.try_recv().ok();
                }
                if !acks.is_empty() {
                    last_progress = Instant::now();
                    last_ack = last_progress;
                    bundle.send(ControlFrame::BlockAck { indices: acks }).await?;
                }
                if state.commit_due() {
                    state.commit(node, false);
                }
            }
            heard = bundle.recv() => match heard? {
                Heard::Gone(path) => {
                    if let Some(ended) = carriers.remove(&path) {
                        ended.cancel();
                    }
                }
                Heard::Frame(frame) => match frame {
                    ControlFrame::Complete { root: announced } => root = Some(announced),
                    ControlFrame::SetPaused { paused, change } => {
                        if pausing.heard(transfer, paused, change)? && !paused {
                            bundle.send(ControlFrame::BitSetSync {
                                received: state.received.clone(),
                            }).await?;
                        }
                    }
                    ControlFrame::Cancel => return Err(SessionEnd::PeerCancelled),
                    ControlFrame::Error { message } => {
                        return Err(TransferError::Remote(message).into());
                    }
                    ControlFrame::Gauges(gauges) => transfer.set_peer_gauges(gauges),
                    ControlFrame::Networks(networks) => transfer.set_peer_networks(networks),
                    ControlFrame::WantAssist => node.dial_assist(transfer),
                    other => return Err(unexpected(&other)),
                },
            },
            Some(Joining { link, bond }) = joins.recv() => {
                let remote = link.session.path().remote;
                let id = bundle.add(link);
                tracing::info!(id, %remote, bond, "one more connection");
                if let Some(link) = bundle.get(id) {
                    carriers.insert(id, start(id, link, !bond));
                }
            }
            _ = paused.changed() => {
                let now_paused = *paused.borrow_and_update();
                if let Some(frame) = pausing.say(now_paused) {
                    bundle.send(frame).await?;
                    if !now_paused {
                        bundle.send(ControlFrame::BitSetSync { received: state.received.clone() })
                            .await?;
                    }
                }
                if now_paused {
                    state.commit(node, true);
                }
                last_progress = Instant::now();
            }
            _ = networks.changed() => {
                let networks = networks.borrow_and_update().clone();
                bundle.send(ControlFrame::Networks(networks)).await?;
            }
            _ = ticks.tick() => {
                bundle.check();
                let now_paused = *transfer.paused.borrow();
                if state.commit_due() || now_paused {
                    state.commit(node, now_paused);
                }
                let gauges = transfer.gauges();
                if gauges != sent_gauges
                    && last_gauges.elapsed() >= GAUGES_INTERVAL
                    && bundle.mention(ControlFrame::Gauges(gauges))
                {
                    (sent_gauges, last_gauges) = (gauges, Instant::now());
                }
                // On a slow connection a block takes longer than the sender waits.
                let now_arrived = bundle.arrived();
                if now_arrived != arrived {
                    arrived = now_arrived;
                    last_progress = Instant::now();
                    if last_ack.elapsed() > SIGN_OF_LIFE {
                        last_ack = last_progress;
                        tracing::debug!(arrived, "still receiving");
                        bundle.send(ControlFrame::BlockAck { indices: Vec::new() }).await?;
                    }
                }
                let idle_ok = *transfer.paused.borrow() || state.received.is_complete();
                if !idle_ok && last_progress.elapsed() > STALL_TIMEOUT {
                    return Err(SessionEnd::Lost("no progress".into()));
                }
            }
        }
    }
}

/// Checks the root, makes the files final and tells the sender.
async fn finalize(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &mut ReceiveState,
    link: &mut Link,
    announced: Digest,
) -> Result<SessionEnd, SessionEnd> {
    transfer.advance(TransferState::Verifying)?;
    let started = Instant::now();
    let root = state.ledger.root();
    let verify = started.elapsed();
    transfer
        .stats
        .verify_us
        .store(verify.as_micros().max(1) as u64, Ordering::Relaxed);
    if root != Some(announced) {
        return Err(TransferError::Integrity("root hash mismatch".into()).into());
    }
    state.settle().await;
    let started = Instant::now();
    let mut saved = Vec::new();
    if matches!(*state.sink, BlockSink::Disk(_)) {
        let (sink, store, id) = (state.sink.clone(), node.store.clone(), state.wire_id);
        let io = node.io.clone();
        let busy = transfer.clone();
        // Tracked, so a cancellation in this moment waits for the renames
        // instead of deleting files underneath them.
        let job = state.jobs.spawn(async move {
            io.run(move || {
                let _busy = busy.stats.disk.start();
                let paths = match &*sink {
                    BlockSink::Disk(disk) => disk.finalize()?,
                    BlockSink::Discard => Vec::new(),
                };
                store.remove_incoming(id)?;
                Ok::<_, StorageError>(paths)
            })
            .await
        });
        saved = job
            .await
            .unwrap_or(Err(StorageError::WorkerFailed))
            .map_err(TransferError::from)?;
    }
    transfer
        .stats
        .finalize_us
        .store(started.elapsed().as_micros() as u64, Ordering::Relaxed);
    transfer.finish(
        announced,
        saved
            .iter()
            .map(|path| path.display().to_string())
            .collect(),
    );
    // The files are in place; losing the peer now changes nothing here.
    let _ = link.send(ControlFrame::Complete { root: announced }).await;
    Ok(SessionEnd::Completed)
}

/// A verified block on its way to the disk.
struct Verified {
    index: u32,
    digest: Digest,
    slab: Slab,
}

/// On phones, starts the one task that writes files from start to end. It ends
/// with the last lane, after writing what it still holds.
fn spawn_writer(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &ReceiveState,
) -> Option<mpsc::UnboundedSender<Verified>> {
    if !node.config.profile.writes_in_order() || matches!(*state.sink, BlockSink::Discard) {
        return None;
    }
    // Unbounded, but every message holds a pool slab.
    let (verified_tx, mut verified) = mpsc::unbounded_channel::<Verified>();
    let pool_slabs = node.pool.stats().capacity_bytes / u64::from(state.plan.block_size());
    // Half the pool may wait behind a gap; the rest keeps the lanes going.
    let mut order = Reorder::new(state.received.clone(), pool_slabs as usize / 2);
    let writer = Writer {
        transfer: transfer.clone(),
        plan: state.plan.clone(),
        sink: state.sink.clone(),
        events: state.events_tx.clone(),
        jobs: state.jobs.clone(),
    };
    state.jobs.spawn(async move {
        loop {
            let patience = if order.is_empty() {
                Duration::MAX
            } else {
                GAP_PATIENCE
            };
            let next = tokio::time::timeout(patience, verified.recv()).await;
            let ended = matches!(next, Ok(None));
            let mut all = next.is_err() || ended;
            if let Ok(Some(block)) = next {
                order.push(block.index, block);
            }
            loop {
                while let Ok(block) = verified.try_recv() {
                    order.push(block.index, block);
                }
                let batch = order.take(all);
                if batch.is_empty() {
                    break;
                }
                let writer = writer.clone();
                let work = move || {
                    for (_, block) in batch {
                        writer.write(block);
                    }
                };
                if tokio::task::spawn_blocking(work).await.is_err() {
                    return;
                }
                all = ended;
            }
            if ended {
                return;
            }
        }
    });
    Some(verified_tx)
}

/// Puts verified blocks on disk and reports them.
#[derive(Clone)]
struct Writer {
    transfer: Arc<Transfer>,
    plan: Arc<TransferPlan>,
    sink: Arc<BlockSink>,
    events: mpsc::UnboundedSender<Event>,
    jobs: TaskTracker,
}

impl Writer {
    /// Writes one block, gives its slab back, reports it, and only then syncs
    /// the file if this was its last block. Blocking.
    fn write(&self, block: Verified) {
        let Verified {
            index,
            digest,
            slab,
        } = block;
        let busy = self.transfer.stats.disk.start();
        let written = self.sink.write_block(index, slab.as_ref());
        drop(slab);
        match written {
            Ok(finished) => {
                busy.moved(self.plan.content_len(index));
                let _ = self.events.send(Event::Written { index, digest });
                if let Some(file_id) = finished {
                    self.sync(file_id);
                }
            }
            Err(error) => {
                let _ = self.events.send(Event::Failed(error.into()));
            }
        }
    }

    /// Syncs a complete file on a thread of its own, so that the next file can
    /// be written in the meantime.
    fn sync(&self, file_id: u32) {
        let (sink, transfer, events) = (
            self.sink.clone(),
            self.transfer.clone(),
            self.events.clone(),
        );
        self.jobs.spawn_blocking(move || {
            let BlockSink::Disk(disk) = &*sink else {
                return;
            };
            let started = Instant::now();
            let _busy = transfer.stats.disk.start();
            if let Err(error) = disk.sync_file(file_id) {
                let _ = events.send(Event::Failed(error.into()));
            }
            transfer
                .stats
                .fsync_us
                .fetch_add(started.elapsed().as_micros() as u64, Ordering::Relaxed);
        });
    }
}

/// Accepts data lanes and starts a reader on each, until `stop`.
fn spawn_lanes(
    context: &LaneContext,
    path: PathId,
    link: &Link,
    stop: &CancellationToken,
    assist: bool,
) {
    let (context, stop) = (context.clone(), stop.clone());
    let (session, arrived) = (link.session.clone(), link.arrived.clone());
    context.jobs.clone().spawn(async move {
        let accept = async {
            while let Ok(Some(lane)) = session.next_recv_lane().await {
                let (context, stop) = (context.clone(), stop.clone());
                let arrived = arrived.clone();
                context.jobs.clone().spawn(async move {
                    tokio::select! {
                        () = stop.cancelled() => {}
                        result = context.read_lane(lane, &arrived, assist) => {
                            let event = match result {
                                Ok(()) => return,
                                Err(LaneError::Lost(reason)) => Event::Lost(path, reason),
                                Err(LaneError::Failed(error)) => Event::Failed(error),
                            };
                            let _ = context.events.send(event);
                        }
                    }
                });
            }
        };
        tokio::select! {
            () = stop.cancelled() => {}
            () = accept => {}
        }
    });
}

#[derive(Clone)]
struct LaneContext {
    node: Arc<Inner>,
    transfer: Arc<Transfer>,
    plan: Arc<TransferPlan>,
    sink: Arc<BlockSink>,
    events: mpsc::UnboundedSender<Event>,
    jobs: TaskTracker,
    /// Blocks on disk. They may come twice over different networks.
    have: Arc<Mutex<BlockBitSet>>,
    /// Where verified blocks go on devices that write in order.
    in_order: Option<mpsc::UnboundedSender<Verified>>,
}

enum LaneError {
    /// The connection broke.
    Lost(String),
    Failed(TransferError),
}

impl From<TransportError> for LaneError {
    fn from(error: TransportError) -> Self {
        match error {
            TransportError::Protocol(error) => error.into(),
            other => Self::Lost(other.to_string()),
        }
    }
}

impl From<ProtocolError> for LaneError {
    fn from(error: ProtocolError) -> Self {
        Self::Failed(error.into())
    }
}

/// Counts a working lane until it ends.
struct Working {
    transfer: Arc<Transfer>,
    assist: bool,
}

impl Working {
    fn counter(&self) -> &AtomicU32 {
        let stats = &self.transfer.stats;
        if self.assist {
            &stats.assist_lanes
        } else {
            &stats.lanes
        }
    }
}

impl Drop for Working {
    fn drop(&mut self) {
        // The end of the session has set it to zero already.
        let _ = self
            .counter()
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                count.checked_sub(1)
            });
    }
}

impl LaneContext {
    async fn read_lane(
        &self,
        mut lane: LaneRx,
        arrived: &AtomicU64,
        assist: bool,
    ) -> Result<(), LaneError> {
        let mut working = None;
        while let Some(header) = lane.recv_header().await? {
            let stats = &self.transfer.stats;
            // Lanes that only stand by are not counted.
            working.get_or_insert_with(|| {
                let working = Working {
                    transfer: self.transfer.clone(),
                    assist,
                };
                working.counter().fetch_add(1, Ordering::Relaxed);
                working
            });
            let block = self.plan.block(header.block_index)?;
            header.check(&block)?;
            let len = block.payload_len as usize;
            let waiting = Instant::now();
            let mut slab = self
                .node
                .pool
                .acquire(len)
                .await
                .map_err(|error| LaneError::Failed(error.into()))?;
            stats
                .pool_wait_us
                .fetch_add(waiting.elapsed().as_micros() as u64, Ordering::Relaxed);
            if header.is_compressed() {
                let small = lane.recv_compressed_len(block.payload_len).await?;
                slab.resize(small as usize);
            }
            let digest = lane.recv_payload(slab.as_mut(), arrived).await?;
            stats.wire_bytes.fetch_add(len as u64, Ordering::Relaxed);
            stats
                .socket_bytes
                .fetch_add(slab.len() as u64, Ordering::Relaxed);
            if lock(&self.have).contains(header.block_index) {
                let _ = self.events.send(Event::Repeated {
                    index: header.block_index,
                });
                continue;
            }
            // Verified and written off the network threads, while this lane
            // already reads the next block.
            let context = self.clone();
            self.jobs.spawn(async move {
                context
                    .store(
                        header.block_index,
                        digest,
                        slab,
                        len,
                        header.is_compressed(),
                    )
                    .await;
            });
        }
        Ok(())
    }

    /// Checks one block and hands it to the disk.
    async fn store(self, index: u32, digest: Digest, mut slab: Slab, len: usize, compressed: bool) {
        let node = self.node.clone();
        let writer = Writer {
            transfer: self.transfer,
            plan: self.plan,
            sink: self.sink,
            events: self.events,
            jobs: self.jobs,
        };
        let (in_order, events) = (self.in_order, writer.events.clone());
        let result = node
            .io
            .run({
                let node = node.clone();
                move || {
                    if compressed {
                        node.compressor.expand(index, &mut slab, len)?;
                    }
                    if hash_block(slab.as_ref()) != digest {
                        return Err(StorageError::CorruptBlock(index));
                    }
                    let block = Verified {
                        index,
                        digest,
                        slab,
                    };
                    match in_order {
                        Some(queue) => queue.send(block).map_err(|_| StorageError::WorkerFailed),
                        None => {
                            writer.write(block);
                            Ok(())
                        }
                    }
                }
            })
            .await;
        match result {
            Ok(()) => {}
            Err(StorageError::CorruptBlock(_)) => {
                let _ = events.send(Event::Corrupt { index });
            }
            Err(error) => {
                let _ = events.send(Event::Failed(error.into()));
            }
        }
    }
}
