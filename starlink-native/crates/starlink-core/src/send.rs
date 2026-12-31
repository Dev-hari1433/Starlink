use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant},
};

use bytes::Bytes;
use starlink_protocol::{
    BlockBitSet, ControlFrame, DataHeader, Digest, DigestLedger, TransferId, TransferPlan,
    hash_block,
};
use starlink_storage::{Slab, SourceSet};
use starlink_transport::LaneTx;
use tokio::{
    sync::{Mutex as AsyncMutex, Notify, mpsc},
    task::JoinSet,
};

use crate::{
    TransferError, TransferState,
    link::Link,
    node::Inner,
    transfer::{SessionEnd, Transfer, lock, unpaused},
};

/// Without any acknowledged block for this long, the route is considered dead.
pub(crate) const STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// A block that keeps arriving damaged points to a broken device, not a glitch.
pub(crate) const MAX_RESENDS: u32 = 64;
/// Blocks read ahead of the lanes.
const EXTRA_READERS: usize = 2;

/// Sender state that survives reconnects.
pub(crate) struct SendState {
    pub source: Arc<SourceSet>,
    pub fingerprint: Digest,
    pub ledger: Arc<Mutex<DigestLedger>>,
}

impl SendState {
    pub fn new(source: SourceSet, fingerprint: Digest) -> Self {
        let blocks = source.plan().total_blocks();
        Self {
            source: Arc::new(source),
            fingerprint,
            ledger: Arc::new(Mutex::new(DigestLedger::new(blocks))),
        }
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
}

/// Sends everything the receiver is missing over one connection.
pub(crate) async fn run(
    node: &Arc<Inner>,
    transfer: &Arc<Transfer>,
    state: &SendState,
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
    state: &SendState,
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
    })
    .await?;
    let received = await_acceptance(state, wire_id, link).await?;

    let plan = state.source.plan().clone();
    let mut acked = received;
    set_progress(transfer, &plan, &acked);
    transfer.note_resumed();

    if *transfer.paused.borrow() {
        transfer.advance(TransferState::Paused)?;
        link.send(ControlFrame::Pause).await?;
    } else {
        transfer.advance(TransferState::Transferring)?;
    }

    let lanes = link
        .session
        .open_send_lanes(node.lanes())
        .await
        .map_err(|error| SessionEnd::Lost(error.to_string()))?;
    transfer
        .stats
        .lanes
        .store(lanes.len() as u32, Ordering::Relaxed);

    let (ready_tx, ready_rx) = mpsc::channel(lanes.len());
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
    for _ in 0..lanes.len() + EXTRA_READERS {
        tasks.spawn(read_blocks(pipeline.clone(), ready_tx.clone()));
    }
    for lane in lanes {
        tasks.spawn(drive_lane(pipeline.clone(), lane));
    }

    let mut paused = transfer.paused.subscribe();
    let mut peer_knows_paused = *paused.borrow_and_update();
    let mut last_progress = Instant::now();
    let mut stall_check = tokio::time::interval(Duration::from_secs(1));
    let mut resends = 0u32;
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
                other => return Err(unexpected(&other)),
            },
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
                let idle_ok = *transfer.paused.borrow() || offered_root.is_some();
                if !idle_ok && last_progress.elapsed() > STALL_TIMEOUT {
                    return Err(SessionEnd::Lost("no progress".into()));
                }
            }
        }
    }
}

async fn await_acceptance(
    state: &SendState,
    wire_id: TransferId,
    link: &mut Link,
) -> Result<BlockBitSet, SessionEnd> {
    let mut accepted = false;
    loop {
        match link.recv().await? {
            ControlFrame::TransferAccept { transfer_id } if transfer_id == wire_id => {
                accepted = true;
            }
            ControlFrame::BitSetSync { received } if accepted => {
                received
                    .validate(state.source.plan().total_blocks())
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
        match load_block(&pipeline, index).await {
            Ok((payload, digest)) => {
                lock(&pipeline.ledger).record(index, digest);
                let sent = match job {
                    Job::Send { retransmit, .. } => ready
                        .send(ReadyBlock {
                            index,
                            retransmit,
                            digest,
                            payload,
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

async fn load_block(pipeline: &Pipeline, index: u32) -> Result<(Slab, Digest), TransferError> {
    let len = pipeline.plan.block(index)?.payload_len as usize;
    let mut slab = pipeline.node.pool.acquire(len).await?;
    let source = pipeline.source.clone();
    #[cfg(feature = "fault-injection")]
    let node = pipeline.node.clone();
    let loaded = pipeline.node.io.run(move || {
        source.read_block(index, slab.as_mut())?;
        let digest = hash_block(slab.as_ref());
        #[cfg(feature = "fault-injection")]
        node.maybe_corrupt(index, slab.as_mut());
        Ok::<_, starlink_storage::StorageError>((slab, digest))
    });
    Ok(loaded.await?)
}

/// Pulls whichever block is ready next, so a slow lane never holds up others.
async fn drive_lane(pipeline: Arc<Pipeline>, mut lane: LaneTx) {
    let paused = pipeline.transfer.paused.subscribe();
    loop {
        let Some(block) = pipeline.ready.lock().await.recv().await else {
            return;
        };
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
        let header = DataHeader::for_block(&desc, block.retransmit);
        let len = block.payload.len() as u64;
        let payload = Bytes::from_owner(block.payload);
        if let Err(error) = lane.send_block(&header, payload, &block.digest).await {
            let _ = pipeline.events.send(Event::Lost(error.to_string())).await;
            return;
        }
        pipeline
            .transfer
            .stats
            .wire_bytes
            .fetch_add(len, Ordering::Relaxed);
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
