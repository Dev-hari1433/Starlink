use std::{
    collections::VecDeque,
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};

use starlink_protocol::{ControlFrame, PeerAuth};
use starlink_transport::{
    AuthenticatedSession, ControlRx, ControlTx, TransportKind, TransportSession,
};
use tokio::{sync::mpsc, task::JoinSet};

use crate::transfer::lock;

const HEARTBEAT: Duration = Duration::from_millis(500);
/// A peer that sends nothing, neither heartbeats nor file data, for this long
/// is gone.
const LIVENESS: Duration = Duration::from_secs(10);
/// More than heartbeats alone bring within [`LIVENESS`].
const SIGN_OF_DATA: u64 = 16 * 1024;
/// How long a closing side waits for its last message to be taken, and the
/// other side for that message, on top of a few round trips.
const LINGER: Duration = Duration::from_millis(300);
/// A slow relay holds back everything for seconds when its queue is full.
const MAX_LINGER: Duration = Duration::from_secs(8);

/// The connection ended before the transfer did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Lost(pub String);

enum Outgoing {
    Frame(ControlFrame),
    Finish,
}

/// An authenticated session with its control stream running: heartbeats, RTT
/// and liveness are handled here, everything else is passed on in order.
pub(crate) struct Link {
    pub session: Arc<dyn TransportSession>,
    pub peer: PeerAuth,
    /// The peer proved possession of a ticket secret, or we dialed by ticket.
    pub verified: bool,
    /// Both devices are on one network, but its LAN port is out of reach.
    pub lan_blocked: bool,
    /// Name of the network, where the addresses do not tell.
    pub network: Option<&'static str>,
    pub rtt_us: Arc<AtomicU64>,
    /// File data received so far, in bytes. On a congested connection it keeps
    /// coming while heartbeats are held up.
    pub arrived: Arc<AtomicU64>,
    /// File data sent so far.
    pub sent: Arc<AtomicU64>,
    epoch: Instant,
    /// When the last message came in, in microseconds since `epoch`.
    heard_us: Arc<AtomicU64>,
    /// `arrived` when it last changed.
    pulse: Mutex<(u64, Instant)>,
    outgoing: mpsc::Sender<Outgoing>,
    incoming: mpsc::Receiver<ControlFrame>,
    stash: VecDeque<ControlFrame>,
    _tasks: JoinSet<()>,
}

impl Link {
    pub fn new(authenticated: AuthenticatedSession) -> Self {
        let AuthenticatedSession {
            session,
            control_tx,
            control_rx,
            peer,
            role: _,
        } = authenticated;
        let (out_tx, out_rx) = mpsc::channel(64);
        let (in_tx, in_rx) = mpsc::channel(64);
        let rtt_us = Arc::new(AtomicU64::new(0));
        let arrived = Arc::new(AtomicU64::new(0));
        let heard_us = Arc::new(AtomicU64::new(0));
        let epoch = Instant::now();
        let mut tasks = JoinSet::new();
        tasks.spawn(write_loop(control_tx, out_rx, epoch));
        tasks.spawn(read_loop(
            control_rx,
            in_tx,
            out_tx.clone(),
            rtt_us.clone(),
            {
                let (session, arrived) = (session.clone(), arrived.clone());
                move || pulse_of(&*session, &arrived)
            },
            heard_us.clone(),
            epoch,
        ));
        Self {
            session,
            peer,
            verified: false,
            lan_blocked: false,
            network: None,
            rtt_us,
            arrived,
            sent: Arc::default(),
            epoch,
            heard_us,
            pulse: Mutex::new((0, epoch)),
            outgoing: out_tx,
            incoming: in_rx,
            stash: VecDeque::new(),
            _tasks: tasks,
        }
    }

    fn linger(&self) -> Duration {
        if self.session.path().kind == TransportKind::QuicRelay {
            return MAX_LINGER;
        }
        let rtt = Duration::from_micros(self.rtt_us.load(Ordering::Relaxed));
        (LINGER + 3 * rtt).min(MAX_LINGER)
    }

    pub async fn send(&self, frame: ControlFrame) -> Result<(), Lost> {
        self.outgoing
            .send(Outgoing::Frame(frame))
            .await
            .map_err(|_| Lost("control stream closed".into()))
    }

    /// Sends what the peer can do without, unless other messages already wait.
    /// A jammed connection takes no message at all for a long time, and waiting
    /// for it here would keep the caller from reading what the peer says.
    pub fn mention(&self, frame: ControlFrame) -> bool {
        self.outgoing.try_send(Outgoing::Frame(frame)).is_ok()
    }

    /// Next frame from the peer. Cancel-safe.
    pub async fn recv(&mut self) -> Result<ControlFrame, Lost> {
        if let Some(frame) = self.stash.pop_front() {
            return Ok(frame);
        }
        self.incoming
            .recv()
            .await
            .ok_or_else(|| Lost("peer disconnected".into()))
    }

    /// [`recv`](Self::recv) for use within a larger wait.
    pub fn poll_recv(&mut self, context: &mut Context<'_>) -> Poll<Result<ControlFrame, Lost>> {
        if let Some(frame) = self.stash.pop_front() {
            return Poll::Ready(Ok(frame));
        }
        self.incoming
            .poll_recv(context)
            .map(|frame| frame.ok_or_else(|| Lost("peer disconnected".into())))
    }

    /// Keeps a message for the next [`recv`](Self::recv).
    pub fn stash(&mut self, frame: ControlFrame) {
        self.stash.push_back(frame);
    }

    /// Whether this is a TCP connection inside a local network.
    pub fn is_lan(&self) -> bool {
        self.session.path().kind == TransportKind::LanTcp
    }

    /// Changes whenever more file data came in.
    pub fn pulse(&self) -> u64 {
        pulse_of(&*self.session, &self.arrived)
    }

    /// The last measured round trip, if there was one yet.
    pub fn round_trip(&self) -> Option<Duration> {
        let rtt = self.rtt_us.load(Ordering::Relaxed);
        (rtt > 0).then(|| Duration::from_micros(rtt))
    }

    /// Time since the peer was last heard, by a message or by file data.
    pub fn silent_for(&self) -> Duration {
        let heard = self.epoch + Duration::from_micros(self.heard_us.load(Ordering::Relaxed));
        let arrived = self.pulse();
        let mut pulse = lock(&self.pulse);
        if pulse.0 != arrived {
            *pulse = (arrived, Instant::now());
        }
        heard.max(pulse.1).elapsed()
    }

    /// Waits for `future` (usually a person) while still noticing that the peer
    /// left or cancelled. Other frames are kept for later.
    pub async fn wait_for<T>(
        &mut self,
        future: impl Future<Output = T>,
    ) -> Result<Option<T>, Lost> {
        tokio::pin!(future);
        loop {
            tokio::select! {
                value = &mut future => return Ok(Some(value)),
                frame = self.incoming.recv() => match frame {
                    None => return Err(Lost("peer disconnected".into())),
                    Some(ControlFrame::Cancel) => return Ok(None),
                    Some(frame) => self.stash.push_back(frame),
                },
            }
        }
    }

    /// Looks for a goodbye after the connection seemed to break. A peer that
    /// cancels closes its data lanes while the message is still on its way.
    pub async fn last_word(&mut self) -> Option<ControlFrame> {
        let linger = self.linger();
        let search = async {
            loop {
                match self.recv().await {
                    Ok(frame @ (ControlFrame::Cancel | ControlFrame::Error { .. })) => {
                        return Some(frame);
                    }
                    Ok(_) => {}
                    Err(Lost(_)) => return None,
                }
            }
        };
        tokio::time::timeout(linger, search).await.ok().flatten()
    }

    /// Sends a last message, gives the peer a moment to take it, and closes.
    pub async fn close_with(mut self, last: Option<ControlFrame>) {
        let linger = if last.is_some() {
            self.linger()
        } else {
            LINGER
        };
        let goodbye = async {
            if let Some(frame) = last {
                let _ = self.send(frame).await;
            }
            let _ = self.outgoing.send(Outgoing::Finish).await;
            while self.incoming.recv().await.is_some() {}
        };
        let _ = tokio::time::timeout(linger, goodbye).await;
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.session.close();
    }
}

async fn write_loop(
    mut control: ControlTx,
    mut outgoing: mpsc::Receiver<Outgoing>,
    epoch: Instant,
) {
    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let frame = tokio::select! {
            message = outgoing.recv() => match message {
                Some(Outgoing::Frame(frame)) => frame,
                Some(Outgoing::Finish) | None => {
                    let _ = control.finish().await;
                    return;
                }
            },
            _ = heartbeat.tick() => ControlFrame::Ping {
                seq: epoch.elapsed().as_micros() as u64,
            },
        };
        if let Err(error) = control.send(&frame).await {
            tracing::debug!(%error, "control stream write failed");
            return;
        }
    }
}

/// On a jammed connection, data keeps coming while none of it can be read,
/// because a lost packet is still on its way again.
fn pulse_of(session: &dyn TransportSession, arrived: &AtomicU64) -> u64 {
    let received = session.received().unwrap_or_default();
    arrived.load(Ordering::Relaxed) + received / SIGN_OF_DATA
}

async fn read_loop(
    mut control: ControlRx,
    incoming: mpsc::Sender<ControlFrame>,
    outgoing: mpsc::Sender<Outgoing>,
    rtt_us: Arc<AtomicU64>,
    pulse: impl Fn() -> u64,
    heard_us: Arc<AtomicU64>,
    epoch: Instant,
) {
    let mut seen = 0;
    loop {
        let next = tokio::time::timeout(LIVENESS, control.recv()).await;
        if matches!(next, Ok(Ok(_))) {
            heard_us.store(epoch.elapsed().as_micros() as u64, Ordering::Relaxed);
        }
        match next {
            Ok(Ok(ControlFrame::Ping { seq })) => {
                // Without waiting, like `Link::mention`.
                let _ = outgoing.try_send(Outgoing::Frame(ControlFrame::Pong { seq }));
            }
            // The echoed value is our own clock, so no per-ping state is needed.
            Ok(Ok(ControlFrame::Pong { seq })) => {
                let now = epoch.elapsed().as_micros() as u64;
                rtt_us.store(now.saturating_sub(seq).max(1), Ordering::Relaxed);
            }
            Ok(Ok(frame)) => {
                if incoming.send(frame).await.is_err() {
                    return;
                }
            }
            Ok(Err(error)) => {
                tracing::debug!(%error, "control stream ended");
                return;
            }
            Err(_) => {
                let now = pulse();
                if now != seen {
                    seen = now;
                    continue;
                }
                tracing::debug!("peer stopped responding");
                return;
            }
        }
    }
}
