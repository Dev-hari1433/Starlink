use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use rustls::pki_types::{CertificateDer, ServerName};
use starlink_protocol::{
    DeviceId, DeviceIdentity, Digest, HandshakeRole, ProtocolError, identity::random_bytes,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    sync::{Semaphore, mpsc},
    task::JoinSet,
};
use tokio_rustls::{TlsAcceptor, TlsConnector, TlsStream};
use tokio_util::sync::CancellationToken;

use crate::{
    AuthenticatedSession, ControlRx, ControlTx, LaneRx, LaneTx, MAX_LANES, PathInfo,
    TransportError, TransportKind, TransportSession,
    session::{EXPORTER_LABEL, HANDSHAKE_TIMEOUT, authenticate},
    tls,
};

/// Requested kernel buffer size per socket.
const SOCKET_BUFFER: usize = 8 * 1024 * 1024;
/// Below this kernel limit, Linux auto-tuning beats a fixed (clamped) buffer.
const MIN_USEFUL_CAP: usize = 4 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// Connections allowed to be mid-handshake at once.
const MAX_PENDING: usize = 64;

const PREFACE_MAGIC: [u8; 4] = *b"SLK1";
const PREFACE_LEN: usize = 22;

type Lane = TlsStream<TcpStream>;
type SessionId = [u8; 16];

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

fn new_socket(addr: SocketAddr) -> Result<TcpSocket, TransportError> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    tune(&socket2::SockRef::from(&socket));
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

/// Session over `1 + N` TLS connections.
#[derive(Debug)]
pub struct TcpSession {
    remote: SocketAddr,
    lanes: Mutex<Vec<Lane>>,
}

impl TcpSession {
    fn take_lanes(&self) -> Vec<Lane> {
        std::mem::take(&mut *self.lanes.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

#[async_trait]
impl TransportSession for TcpSession {
    fn path(&self) -> PathInfo {
        PathInfo {
            kind: TransportKind::LanTcp,
            remote: self.remote.to_string(),
            rtt: None,
        }
    }

    async fn open_send_lanes(&self, _lanes: usize) -> Result<Vec<LaneTx>, TransportError> {
        let lanes = self.take_lanes();
        if lanes.is_empty() {
            return Err(TransportError::Closed);
        }
        Ok(lanes
            .into_iter()
            .map(|lane| LaneTx::Tcp(Box::new(lane)))
            .collect())
    }

    async fn next_recv_lane(&self) -> Result<Option<LaneRx>, TransportError> {
        let lane = self
            .lanes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop();
        Ok(lane.map(|lane| LaneRx::Tcp(Box::new(lane))))
    }

    fn close(&self) {
        drop(self.take_lanes());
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

struct PendingSession {
    certificate: CertificateDer<'static>,
    lanes: mpsc::Sender<Lane>,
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
    /// `expected_peer` (any device when `None`).
    pub async fn connect(
        &self,
        addrs: &[SocketAddr],
        expected_peer: Option<DeviceId>,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        if addrs.is_empty() {
            return Err(TransportError::Unreachable("no LAN address known".into()));
        }
        let mut attempts = JoinSet::new();
        for addr in addrs.iter().copied() {
            let identity = self.identity.clone();
            let name = self.device_name.clone();
            attempts.spawn(async move { dial(addr, &identity, &name, expected_peer, lanes).await });
        }
        let mut last_error = TransportError::Closed;
        while let Some(result) = attempts.join_next().await {
            match result {
                Ok(Ok(session)) => return Ok(session),
                Ok(Err(error)) => {
                    tracing::debug!(%error, "LAN candidate failed");
                    last_error = error;
                }
                Err(_) => {}
            }
        }
        Err(last_error)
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
    async fn admit(&self, stream: TcpStream, remote: SocketAddr) -> Result<(), TransportError> {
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
        let lanes = {
            let pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
            pending
                .get(&preface.session)
                .filter(|session| session.certificate == *certificate)
                .map(|session| session.lanes.clone())
        };
        // Same certificate as the authenticated control stream, or no entry.
        let lanes = lanes.ok_or(ProtocolError::AuthFailed("data lane without a session"))?;
        lanes.send(stream).await.map_err(|_| TransportError::Closed)
    }

    async fn admit_control(
        &self,
        stream: Lane,
        preface: Preface,
        certificate: CertificateDer<'static>,
        remote: SocketAddr,
    ) -> Result<(), TransportError> {
        let expected = usize::from(preface.lanes);
        let (lane_tx, mut lane_rx) = mpsc::channel(expected);
        {
            let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
            if pending.contains_key(&preface.session) {
                return Err(ProtocolError::AuthFailed("duplicate session").into());
            }
            pending.insert(
                preface.session,
                PendingSession {
                    certificate,
                    lanes: lane_tx,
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
            let mut lanes = Vec::with_capacity(expected);
            while lanes.len() < expected {
                let lane = tokio::time::timeout(HANDSHAKE_TIMEOUT, lane_rx.recv())
                    .await
                    .map_err(|_| TransportError::Timeout("waiting for data lanes"))?;
                lanes.push(lane.ok_or(TransportError::Closed)?);
            }
            Ok::<_, TransportError>(AuthenticatedSession {
                session: Arc::new(TcpSession {
                    remote,
                    lanes: Mutex::new(lanes),
                }),
                control_tx: tx,
                control_rx: rx,
                peer,
                role: HandshakeRole::Listener,
            })
        }
        .await;
        self.pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&preface.session);
        self.ready
            .send(assembled?)
            .await
            .map_err(|_| TransportError::Closed)
    }
}

async fn open_tls(
    addr: SocketAddr,
    connector: &TlsConnector,
    preface: Preface,
) -> Result<Lane, TransportError> {
    let opening = async {
        let stream = new_socket(addr)?.connect(addr).await?;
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
    let control = open_tls(addr, &connector, preface(0)).await?;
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
    let mut opening = JoinSet::new();
    for lane in 1..=count {
        let connector = connector.clone();
        let preface = preface(lane);
        opening.spawn(async move { open_tls(addr, &connector, preface).await });
    }
    let mut lanes = Vec::with_capacity(usize::from(count));
    while let Some(lane) = opening.join_next().await {
        let lane = lane.map_err(|_| TransportError::Closed)??;
        if peer_certificate(&lane) != certificate {
            return Err(ProtocolError::AuthFailed("data lane reached another peer").into());
        }
        lanes.push(lane);
    }
    Ok(AuthenticatedSession {
        session: Arc::new(TcpSession {
            remote: addr,
            lanes: Mutex::new(lanes),
        }),
        control_tx: tx,
        control_rx: rx,
        peer,
        role: HandshakeRole::Dialer,
    })
}

/// Addresses that can only belong to the local network.
pub fn is_lan_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_unique_local() || v6.is_loopback(),
    }
}

/// This device's LAN addresses. Loopback is included only on request.
pub fn local_lan_ips(include_loopback: bool) -> Vec<IpAddr> {
    let mut ips: Vec<IpAddr> = match if_addrs::get_if_addrs() {
        Ok(interfaces) => interfaces
            .into_iter()
            .map(|interface| interface.ip())
            .filter(|ip| is_lan_address(ip) && (include_loopback || !ip.is_loopback()))
            .collect(),
        Err(error) => {
            tracing::warn!(%error, "cannot list network interfaces");
            Vec::new()
        }
    };
    ips.sort();
    ips.dedup();
    ips
}
