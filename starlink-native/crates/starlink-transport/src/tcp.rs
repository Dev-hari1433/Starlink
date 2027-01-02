use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use rustls::pki_types::{CertificateDer, ServerName};
use starlink_discovery::nic::Medium;
use starlink_protocol::{
    DeviceId, DeviceIdentity, Digest, HandshakeRole, ProtocolError, identity::random_bytes,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    sync::{Mutex as AsyncMutex, Semaphore, mpsc},
    task::JoinSet,
    time::Instant,
};
use tokio_rustls::{TlsAcceptor, TlsConnector, TlsStream};
use tokio_util::sync::CancellationToken;

use crate::{
    AuthenticatedSession, ControlRx, ControlTx, LaneRx, LaneTx, Losses, MAX_LANES, PathInfo,
    TransportError, TransportKind, TransportSession,
    session::{EXPORTER_LABEL, HANDSHAKE_TIMEOUT, authenticate},
    tls,
};

/// Requested kernel buffer size per socket, except on Windows.
const SOCKET_BUFFER: usize = 8 * 1024 * 1024;
/// Below this kernel limit, Linux auto-tuning beats a fixed (clamped) buffer.
const MIN_USEFUL_CAP: usize = 4 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// Extra time for a cable to answer after Wi-Fi did.
const FASTER_MEDIUM: Duration = Duration::from_millis(300);
/// Notices a vanished peer, and keeps idle lanes open in routers and firewalls.
const KEEPALIVE_AFTER: Duration = Duration::from_secs(15);
const KEEPALIVE_EVERY: Duration = Duration::from_secs(5);
/// Plaintext that rustls takes in one go: many full 16 KiB records.
const TLS_BUFFER: usize = 256 * 1024;
/// How long a running session waits for lanes that were announced.
const LANES_TIMEOUT: Duration = Duration::from_secs(30);
/// Connections allowed to be mid-handshake at once.
const MAX_PENDING: usize = 64;

const PREFACE_MAGIC: [u8; 4] = *b"SLK1";
const PREFACE_LEN: usize = 22;

type Lane = TlsStream<TcpStream>;
type SessionId = [u8; 16];

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// First bytes on every connection: which session, and which lane of it.
/// Lane 0 is the control stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Preface {
    session: SessionId,
    lane: u8,
    lanes: u8,
}

impl Preface {
    fn encode(self) -> [u8; PREFACE_LEN] {
        let mut out = [0; PREFACE_LEN];
        out[..4].copy_from_slice(&PREFACE_MAGIC);
        out[4..20].copy_from_slice(&self.session);
        out[20] = self.lane;
        out[21] = self.lanes;
        out
    }

    async fn read(stream: &mut Lane) -> Result<Self, TransportError> {
        let mut raw = [0; PREFACE_LEN];
        stream.read_exact(&mut raw).await?;
        let mut session = [0; 16];
        session.copy_from_slice(&raw[4..20]);
        let preface = Self {
            session,
            lane: raw[20],
            lanes: raw[21],
        };
        let lanes_ok = (1..=MAX_LANES).contains(&usize::from(preface.lanes));
        if raw[..4] != PREFACE_MAGIC || !lanes_ok || preface.lane > preface.lanes {
            return Err(ProtocolError::AuthFailed("bad connection preface").into());
        }
        Ok(preface)
    }
}

/// Applies the multi-gigabit socket profile. Every option is best effort.
fn tune(socket: &socket2::SockRef<'_>) {
    if let Err(error) = socket.set_tcp_nodelay(true) {
        tracing::debug!(%error, "TCP_NODELAY unavailable");
    }
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(KEEPALIVE_AFTER)
        .with_interval(KEEPALIVE_EVERY);
    if let Err(error) = socket.set_tcp_keepalive(&keepalive) {
        tracing::debug!(%error, "TCP keep-alive unavailable");
    }
    // Windows sizes its windows by itself, up to what the link can carry. Any
    // explicit size, however large, turns that off.
    if cfg!(windows) {
        return;
    }
    if kernel_cap("/proc/sys/net/core/wmem_max") {
        let _ = socket.set_send_buffer_size(SOCKET_BUFFER);
    }
    if kernel_cap("/proc/sys/net/core/rmem_max") {
        let _ = socket.set_recv_buffer_size(SOCKET_BUFFER);
    }
}

/// Linux silently clamps explicit sizes to this limit *and* turns auto-tuning
/// off, so a low limit would make lanes slower than the default.
fn kernel_cap(path: &str) -> bool {
    if !cfg!(any(target_os = "linux", target_os = "android")) {
        return true;
    }
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| text.trim().parse::<usize>().ok())
        .is_some_and(|cap| cap >= MIN_USEFUL_CAP)
}

/// Connects through the adapter that has the address `from`, if given.
fn new_socket(addr: SocketAddr, from: Option<IpAddr>) -> Result<TcpSocket, TransportError> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    tune(&socket2::SockRef::from(&socket));
    if let Some(from) = from {
        socket.bind(SocketAddr::new(from, 0))?;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if let Some(name) = starlink_discovery::nic::adapter_name(from)
            && let Err(error) = socket.bind_device(Some(name.as_bytes()))
        {
            // The address alone decides where the system routes by it.
            tracing::debug!(%error, "cannot bind to the adapter");
        }
    }
    Ok(socket)
}

/// Value only the two ends of this very TLS connection can compute.
fn exporter(stream: &Lane) -> Result<Digest, TransportError> {
    let out = [0u8; 32];
    match stream {
        TlsStream::Client(tls) => tls
            .get_ref()
            .1
            .export_keying_material(out, EXPORTER_LABEL, None),
        TlsStream::Server(tls) => tls
            .get_ref()
            .1
            .export_keying_material(out, EXPORTER_LABEL, None),
    }
    .map_err(TransportError::tls)
}

fn peer_certificate(stream: &Lane) -> Option<CertificateDer<'static>> {
    let (_, connection) = stream.get_ref();
    connection
        .peer_certificates()
        .and_then(<[_]>::first)
        .map(|cert| cert.clone().into_owned())
}

/// Session over `1 + N` TLS connections. It starts with the control stream;
/// lanes join while it runs.
#[derive(Debug)]
pub struct TcpSession {
    remote: SocketAddr,
    local: Option<SocketAddr>,
    lanes: AsyncMutex<mpsc::Receiver<Lane>>,
    /// Ends the tasks that still open or accept lanes.
    closed: CancellationToken,
}

impl TcpSession {
    async fn next_lane(&self) -> Option<Box<Lane>> {
        let next = async { self.lanes.lock().await.recv().await };
        let mut lane = tokio::select! {
            biased;
            () = self.closed.cancelled() => None,
            lane = next => lane,
        }?;
        match &mut lane {
            TlsStream::Client(tls) => tls.get_mut().1.set_buffer_limit(Some(TLS_BUFFER)),
            TlsStream::Server(tls) => tls.get_mut().1.set_buffer_limit(Some(TLS_BUFFER)),
        }
        Some(Box::new(lane))
    }
}

#[async_trait]
impl TransportSession for TcpSession {
    fn path(&self) -> PathInfo {
        PathInfo {
            kind: TransportKind::LanTcp,
            remote: self.remote.to_string(),
            local: self.local,
            rtt: None,
        }
    }

    async fn next_send_lane(&self) -> Result<Option<LaneTx>, TransportError> {
        Ok(self.next_lane().await.map(LaneTx::Tcp))
    }

    async fn next_recv_lane(&self) -> Result<Option<LaneRx>, TransportError> {
        Ok(self.next_lane().await.map(LaneRx::Tcp))
    }

    fn received(&self) -> Option<u64> {
        None
    }

    fn losses(&self) -> Option<Losses> {
        // Known per lane, see `LaneTx::tcp_health`.
        None
    }

    fn close(&self) {
        self.closed.cancel();
    }
}

impl Drop for TcpSession {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

/// Listening and dialing side of the LAN engine.
#[derive(Debug)]
pub struct LanTcpTransport {
    identity: Arc<DeviceIdentity>,
    device_name: String,
    port: u16,
    shutdown: CancellationToken,
}

#[derive(Clone)]
struct PendingSession {
    certificate: CertificateDer<'static>,
    lanes: mpsc::Sender<Lane>,
    /// Gains a permit for every lane that joined.
    joined: Arc<Semaphore>,
}

struct Acceptor {
    identity: Arc<DeviceIdentity>,
    device_name: String,
    tls: TlsAcceptor,
    pending: Mutex<HashMap<SessionId, PendingSession>>,
    ready: mpsc::Sender<AuthenticatedSession>,
}

impl LanTcpTransport {
    /// Binds the listener and starts accepting authenticated sessions into `ready`.
    pub async fn bind(
        identity: Arc<DeviceIdentity>,
        device_name: String,
        port: u16,
        ready: mpsc::Sender<AuthenticatedSession>,
    ) -> Result<Self, TransportError> {
        let listener = listen(port)?;
        let port = listener.local_addr()?.port();
        let shutdown = CancellationToken::new();
        let acceptor = Arc::new(Acceptor {
            identity: identity.clone(),
            device_name: device_name.clone(),
            tls: TlsAcceptor::from(tls::server_config()?),
            pending: Mutex::default(),
            ready,
        });
        tokio::spawn(accept_loop(listener, acceptor, shutdown.clone()));
        Ok(Self {
            identity,
            device_name,
            port,
            shutdown,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
    }

    /// Dials all addresses at once and keeps the first that authenticates as
    /// `expected_peer` (any device when `None`). One over a faster medium gets
    /// a moment longer to answer.
    pub async fn connect(
        &self,
        addrs: &[(SocketAddr, Option<Medium>)],
        expected_peer: Option<DeviceId>,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        if addrs.is_empty() {
            return Err(TransportError::Unreachable("no LAN address known".into()));
        }
        let mut attempts = JoinSet::new();
        let mut open: Vec<Option<Medium>> = addrs.iter().map(|(_, medium)| *medium).collect();
        for (addr, medium) in addrs.iter().copied() {
            let identity = self.identity.clone();
            let name = self.device_name.clone();
            attempts.spawn(async move {
                let dialed = dial(addr, None, &identity, &name, expected_peer, lanes).await;
                (medium, dialed)
            });
        }
        let mut last_error = TransportError::Closed;
        let mut best: Option<(Option<Medium>, AuthenticatedSession)> = None;
        let mut patience = Instant::now();
        loop {
            let result = if best.is_some() {
                match tokio::time::timeout_at(patience, attempts.join_next()).await {
                    Ok(result) => result,
                    Err(_) => break,
                }
            } else {
                attempts.join_next().await
            };
            let Some(result) = result else { break };
            let Ok((medium, dialed)) = result else {
                continue;
            };
            if let Some(position) = open.iter().position(|other| *other == medium) {
                open.swap_remove(position);
            }
            match dialed {
                Ok(session) => {
                    if best.is_none() {
                        patience = Instant::now() + FASTER_MEDIUM;
                    }
                    if best.as_ref().is_none_or(|(known, _)| medium > *known) {
                        best = Some((medium, session));
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, "LAN candidate failed");
                    last_error = error;
                }
            }
            if let Some((medium, _)) = &best
                && open.iter().all(|other| other <= medium)
            {
                break;
            }
        }
        best.map(|(_, session)| session).ok_or(last_error)
    }

    /// Dials one address through the adapter that has the address `from`.
    pub async fn connect_from(
        &self,
        from: IpAddr,
        addr: SocketAddr,
        expected_peer: DeviceId,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        dial(
            addr,
            Some(from),
            &self.identity,
            &self.device_name,
            Some(expected_peer),
            lanes,
        )
        .await
    }
}

impl Drop for LanTcpTransport {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

fn listen(port: u16) -> Result<TcpListener, TransportError> {
    // Dual-stack where available, plain IPv4 otherwise.
    let dual_stack = || -> std::io::Result<TcpListener> {
        let socket = socket2::Socket::new(
            socket2::Domain::IPV6,
            socket2::Type::STREAM,
            Some(socket2::Protocol::TCP),
        )?;
        socket.set_only_v6(false)?;
        bind_and_listen(socket, SocketAddr::from(([0u16; 8], port)))
    };
    match dual_stack() {
        Ok(listener) => Ok(listener),
        Err(error) => {
            tracing::debug!(%error, "IPv6 listener unavailable, using IPv4");
            let socket = socket2::Socket::new(
                socket2::Domain::IPV4,
                socket2::Type::STREAM,
                Some(socket2::Protocol::TCP),
            )?;
            Ok(bind_and_listen(
                socket,
                SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)),
            )?)
        }
    }
}

fn bind_and_listen(socket: socket2::Socket, addr: SocketAddr) -> std::io::Result<TcpListener> {
    // On Windows this option would let another process steal the port.
    #[cfg(not(windows))]
    socket.set_reuse_address(true)?;
    // Accepted sockets inherit the buffer sizes, including the TCP window scale.
    tune(&socket2::SockRef::from(&socket));
    socket.set_nonblocking(true)?;
    socket.bind(&addr.into())?;
    socket.listen(128)?;
    TcpListener::from_std(socket.into())
}

async fn accept_loop(listener: TcpListener, acceptor: Arc<Acceptor>, shutdown: CancellationToken) {
    let slots = Arc::new(Semaphore::new(MAX_PENDING));
    loop {
        let accepted = tokio::select! {
            () = shutdown.cancelled() => return,
            accepted = listener.accept() => accepted,
        };
        let (stream, remote) = match accepted {
            Ok(accepted) => accepted,
            Err(error) => {
                // Typically a transient lack of file descriptors.
                tracing::warn!(%error, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            tracing::warn!(%remote, "too many pending connections");
            continue;
        };
        let acceptor = acceptor.clone();
        let shutdown = shutdown.clone();
        tokio::spawn(async move {
            let _slot = slot;
            tokio::select! {
                () = shutdown.cancelled() => {}
                result = acceptor.admit(stream, remote) => if let Err(error) = result {
                    tracing::debug!(%remote, %error, "rejected LAN connection");
                }
            }
        });
    }
}

impl Acceptor {
    async fn admit(
        self: Arc<Self>,
        stream: TcpStream,
        remote: SocketAddr,
    ) -> Result<(), TransportError> {
        tune(&socket2::SockRef::from(&stream));
        let opening = async {
            let mut stream = TlsStream::Server(self.tls.accept(stream).await?);
            let preface = Preface::read(&mut stream).await?;
            Ok::<_, TransportError>((stream, preface))
        };
        let (stream, preface) = tokio::time::timeout(HANDSHAKE_TIMEOUT, opening)
            .await
            .map_err(|_| TransportError::Timeout("accepting a LAN connection"))??;
        let certificate =
            peer_certificate(&stream).ok_or(TransportError::tls("peer sent no certificate"))?;
        if preface.lane == 0 {
            self.admit_control(stream, preface, certificate, remote)
                .await
        } else {
            self.admit_lane(stream, preface, &certificate).await
        }
    }

    async fn admit_lane(
        &self,
        stream: Lane,
        preface: Preface,
        certificate: &CertificateDer<'static>,
    ) -> Result<(), TransportError> {
        // Same certificate as the authenticated control stream, or no entry.
        let session = lock(&self.pending)
            .get(&preface.session)
            .filter(|session| session.certificate == *certificate)
            .cloned()
            .ok_or(ProtocolError::AuthFailed("data lane without a session"))?;
        // Room for every announced lane; anything beyond that is refused.
        session
            .lanes
            .try_send(stream)
            .map_err(|_| TransportError::Closed)?;
        session.joined.add_permits(1);
        Ok(())
    }

    async fn admit_control(
        self: Arc<Self>,
        stream: Lane,
        preface: Preface,
        certificate: CertificateDer<'static>,
        remote: SocketAddr,
    ) -> Result<(), TransportError> {
        let expected = usize::from(preface.lanes);
        let local = stream.get_ref().0.local_addr().ok();
        let (lane_tx, lane_rx) = mpsc::channel(expected);
        let all_joined = Arc::new(Semaphore::new(0));
        {
            let mut pending = lock(&self.pending);
            if pending.contains_key(&preface.session) {
                return Err(ProtocolError::AuthFailed("duplicate session").into());
            }
            pending.insert(
                preface.session,
                PendingSession {
                    certificate,
                    lanes: lane_tx,
                    joined: all_joined.clone(),
                },
            );
        }
        let assembled = async {
            let binding = exporter(&stream)?;
            let (reader, writer) = tokio::io::split(stream);
            let (mut tx, mut rx) = (ControlTx::new(writer), ControlRx::new(reader));
            let peer = authenticate(
                &self.identity,
                &self.device_name,
                HandshakeRole::Listener,
                binding,
                None,
                &mut tx,
                &mut rx,
            )
            .await?;
            Ok::<_, TransportError>((peer, tx, rx))
        }
        .await;
        let forget = {
            let (acceptor, session) = (self.clone(), preface.session);
            move || {
                lock(&acceptor.pending).remove(&session);
            }
        };
        let (peer, control_tx, control_rx) = match assembled {
            Ok(parts) => parts,
            Err(error) => {
                forget();
                return Err(error);
            }
        };
        let closed = CancellationToken::new();
        // Lanes may join until all have arrived, or nobody waits any more.
        tokio::spawn({
            let closed = closed.clone();
            async move {
                tokio::select! {
                    () = closed.cancelled() => {}
                    _ = all_joined.acquire_many(expected as u32) => {}
                    () = tokio::time::sleep(LANES_TIMEOUT) => {}
                }
                forget();
            }
        });
        self.ready
            .send(AuthenticatedSession {
                session: Arc::new(TcpSession {
                    remote,
                    local,
                    lanes: AsyncMutex::new(lane_rx),
                    closed,
                }),
                control_tx,
                control_rx,
                peer,
                role: HandshakeRole::Listener,
            })
            .await
            .map_err(|_| TransportError::Closed)
    }
}

async fn open_tls(
    addr: SocketAddr,
    from: Option<IpAddr>,
    connector: &TlsConnector,
    preface: Preface,
) -> Result<Lane, TransportError> {
    let opening = async {
        let stream = new_socket(addr, from)?.connect(addr).await?;
        let name = ServerName::try_from("starlink.local").map_err(TransportError::tls)?;
        let mut stream = TlsStream::Client(connector.connect(name, stream).await?);
        stream.write_all(&preface.encode()).await?;
        stream.flush().await?;
        Ok::<_, TransportError>(stream)
    };
    tokio::time::timeout(CONNECT_TIMEOUT, opening)
        .await
        .map_err(|_| TransportError::Timeout("connecting over the LAN"))?
}

async fn dial(
    addr: SocketAddr,
    from: Option<IpAddr>,
    identity: &DeviceIdentity,
    device_name: &str,
    expected_peer: Option<DeviceId>,
    lanes: usize,
) -> Result<AuthenticatedSession, TransportError> {
    let connector = TlsConnector::from(tls::client_config()?);
    let session = random_bytes()?;
    let count = lanes.clamp(1, MAX_LANES) as u8;
    let preface = |lane| Preface {
        session,
        lane,
        lanes: count,
    };
    let control = open_tls(addr, from, &connector, preface(0)).await?;
    let local = control.get_ref().0.local_addr().ok();
    let certificate = peer_certificate(&control);
    let binding = exporter(&control)?;
    let (reader, writer) = tokio::io::split(control);
    let (mut tx, mut rx) = (ControlTx::new(writer), ControlRx::new(reader));
    let peer = authenticate(
        identity,
        device_name,
        HandshakeRole::Dialer,
        binding,
        expected_peer,
        &mut tx,
        &mut rx,
    )
    .await?;
    let closed = CancellationToken::new();
    let (lane_tx, lane_rx) = mpsc::channel(usize::from(count));
    // The transfer starts with the first lane; the others follow while it runs.
    for lane in 1..=count {
        let (connector, preface) = (connector.clone(), preface(lane));
        let (lane_tx, certificate) = (lane_tx.clone(), certificate.clone());
        let closed = closed.clone();
        tokio::spawn(async move {
            let opened = tokio::select! {
                () = closed.cancelled() => return,
                opened = open_tls(addr, from, &connector, preface) => opened,
            };
            match opened {
                Ok(lane) if peer_certificate(&lane) == certificate => {
                    let _ = lane_tx.send(lane).await;
                }
                Ok(_) => tracing::warn!("data lane reached another peer"),
                Err(error) => tracing::debug!(%error, "cannot open another lane"),
            }
        });
    }
    Ok(AuthenticatedSession {
        session: Arc::new(TcpSession {
            remote: addr,
            local,
            lanes: AsyncMutex::new(lane_rx),
            closed,
        }),
        control_tx: tx,
        control_rx: rx,
        peer,
        role: HandshakeRole::Dialer,
    })
}
