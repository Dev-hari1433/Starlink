use std::{
    net::SocketAddr,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicI32, Ordering},
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, TransportAddr,
    Watcher as _,
    endpoint::WeakConnectionHandle,
    endpoint::{
        Connection, IdleTimeout, MtuDiscoveryConfig, QuicTransportConfig, RecvStream, SendStream,
        VarInt, presets,
    },
};
use starlink_discovery::nic;
use starlink_protocol::{ALPN, BOND_ALPN, DeviceIdentity, Digest, HandshakeRole, ProtocolError};
use tokio::sync::{Semaphore, mpsc};

use crate::{
    AuthenticatedSession, ControlRx, ControlTx, ExtraNetwork, LaneRx, LaneTx, Losses, MAX_LANES,
    MAX_QUIC_LANES, PathInfo, PeerAddr, RelayPolicy, TransportError, TransportKind,
    TransportSession,
    congestion::AdaptiveConfig,
    extra,
    session::{EXPORTER_LABEL, HANDSHAKE_TIMEOUT, authenticate},
};

const IDLE_TIMEOUT_MS: u32 = 15_000;
/// The largest UDP payload of an ordinary Ethernet or Wi-Fi network over IPv4.
/// Path discovery starts low and only goes as far as packets really arrive.
const ETHERNET_MTU: u16 = 1_472;
/// The same where an adapter is set up for jumbo frames.
const JUMBO_MTU: u16 = 8_952;
/// IPv4 and UDP headers, which an adapter's MTU includes.
const IP_UDP_HEADERS: u32 = 28;
const MAX_PENDING: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// How long tickets wait for a relay assignment, counted from the start. A
/// device without internet must not wait again for every ticket.
const RELAY_WAIT: Duration = Duration::from_secs(5);
/// How long it waits for the endpoint's own addresses, which usually takes
/// a few milliseconds.
const ADDRESS_WAIT: Duration = Duration::from_secs(2);

/// How long punching a hole may take before a second network is given up.
const DIRECT_WAIT: Duration = Duration::from_secs(15);

/// How long a diagnosis waits for the first network probe.
const PROBE_WAIT: Duration = Duration::from_secs(8);

/// Flow-control windows, in bytes. They bound what QUIC may buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuicWindows {
    pub stream: u32,
    pub connection: u32,
}

impl QuicWindows {
    /// Keeps a gigabit path with a long round trip busy.
    pub const LARGE: Self = Self {
        stream: 32 * 1024 * 1024,
        connection: 64 * 1024 * 1024,
    };
    /// For phones: no more than their slabs can take in.
    pub const SMALL: Self = Self {
        stream: 16 * 1024 * 1024,
        connection: 32 * 1024 * 1024,
    };
}

impl Default for QuicWindows {
    fn default() -> Self {
        Self::LARGE
    }
}

/// How the router in front of this device treats UDP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NatMapping {
    /// No probe finished, or relays are disabled.
    Unknown,
    /// The public address is this device's own.
    Open,
    /// One public port for all peers: direct connections usually work.
    Consistent,
    /// Another public port for each peer (symmetric): often needs a relay.
    PerPeer,
    /// No UDP answer from the internet: transfers go through a relay.
    UdpBlocked,
}

/// Result of probing the internet side of this device.
#[derive(Debug, Clone, PartialEq)]
pub struct QuicDiagnosis {
    pub relay_url: Option<String>,
    pub relay_connected: bool,
    pub relay_rtt: Option<Duration>,
    pub nat: NatMapping,
    pub public_v4: Option<SocketAddr>,
    pub public_v6: Option<SocketAddr>,
    pub captive_portal: bool,
}

/// Session over one `iroh` connection.
#[derive(Debug)]
pub struct QuicSession {
    connection: Connection,
    /// Lanes opened for sending.
    opened: AtomicI32,
    /// Reported while the connection moves between two paths.
    last_path: Mutex<PathInfo>,
}

#[async_trait]
impl TransportSession for QuicSession {
    fn path(&self) -> PathInfo {
        let paths = self.connection.paths();
        let active = paths
            .iter()
            .find(|path| path.is_selected())
            .or_else(|| paths.iter().next());
        match active {
            Some(path) => {
                let info = PathInfo {
                    kind: if path.is_relay() {
                        TransportKind::QuicRelay
                    } else {
                        TransportKind::QuicDirect
                    },
                    remote: match path.remote_addr() {
                        TransportAddr::Ip(addr) => addr.to_string(),
                        TransportAddr::Relay(url) => url.to_string(),
                        _ => "custom".to_owned(),
                    },
                    local: None,
                    rtt: Some(path.rtt()),
                };
                info.clone_into(
                    &mut self
                        .last_path
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner),
                );
                info
            }
            None => self
                .last_path
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
        }
    }

    async fn next_send_lane(&self) -> Result<Option<LaneTx>, TransportError> {
        let lane = self.opened.fetch_add(1, Ordering::Relaxed);
        if lane >= MAX_QUIC_LANES as i32 {
            return Ok(None);
        }
        let stream = self
            .connection
            .open_uni()
            .await
            .map_err(TransportError::quic)?;
        // On a slow connection, one block after the other gets through
        // instead of all of them at the same time.
        stream.set_priority(-lane).map_err(TransportError::quic)?;
        Ok(Some(LaneTx::Quic(stream)))
    }

    fn received(&self) -> Option<u64> {
        Some(self.connection.stats().udp_rx.bytes)
    }

    fn losses(&self) -> Option<Losses> {
        let mut total = Losses::default();
        for path in self.connection.paths().iter() {
            let stats = path.stats();
            total.congestion_events += stats.congestion_events;
            total.lost_packets += stats.lost_packets;
        }
        Some(total)
    }

    async fn next_recv_lane(&self) -> Result<Option<LaneRx>, TransportError> {
        self.connection
            .accept_uni()
            .await
            .map(|stream| Some(LaneRx::Quic(stream)))
            .map_err(TransportError::quic)
    }

    fn close(&self) {
        self.connection.close(VarInt::from_u32(0), b"done");
    }
}

/// `iroh` endpoint that dials and accepts Starlink sessions.
#[derive(Debug)]
pub struct IrohQuicTransport {
    endpoint: Endpoint,
    identity: Arc<DeviceIdentity>,
    device_name: String,
    relays: RelayPolicy,
    windows: QuicWindows,
    started: Instant,
}

/// Largest payload worth probing for. Looking for jumbo frames that no adapter
/// can send would only delay finding the real limit.
fn mtu_limit(adapter_mtu: Option<u32>) -> u16 {
    let payload = adapter_mtu
        .unwrap_or_default()
        .saturating_sub(IP_UDP_HEADERS);
    payload.clamp(ETHERNET_MTU.into(), JUMBO_MTU.into()) as u16
}

/// Writes down how the network behaves, for support.
async fn report(connection: WeakConnectionHandle) {
    let mut ticks = tokio::time::interval(Duration::from_secs(5));
    while let Some(connection) = connection.upgrade() {
        if connection.close_reason().is_some() {
            return;
        }
        for path in connection.paths().iter() {
            let stats = path.stats();
            tracing::debug!(
                relay = path.is_relay(),
                selected = path.is_selected(),
                rtt = ?stats.rtt,
                window = stats.cwnd,
                bits_per_second = stats.bandwidth_estimate,
                sent = stats.udp_tx.bytes,
                received = stats.udp_rx.bytes,
                lost = stats.lost_bytes,
                "QUIC path"
            );
        }
        drop(connection);
        ticks.tick().await;
    }
}

fn transport_config(
    windows: QuicWindows,
    loopback: bool,
) -> Result<QuicTransportConfig, TransportError> {
    let mut mtu = MtuDiscoveryConfig::default();
    mtu.upper_bound(mtu_limit(nic::largest_mtu(loopback)));
    Ok(QuicTransportConfig::builder()
        .congestion_controller_factory(Arc::new(AdaptiveConfig::default()))
        .stream_receive_window(VarInt::from_u32(windows.stream))
        .receive_window(VarInt::from_u32(windows.connection))
        .send_window(u64::from(windows.connection))
        .max_concurrent_bidi_streams(VarInt::from_u32(1))
        .max_concurrent_uni_streams(VarInt::from_u32(MAX_LANES as u32))
        .max_idle_timeout(Some(IdleTimeout::from(VarInt::from_u32(IDLE_TIMEOUT_MS))))
        .mtu_discovery_config(Some(mtu))
        .build())
}

impl IrohQuicTransport {
    /// Binds the endpoint and starts accepting authenticated sessions into `ready`.
    pub async fn bind(
        identity: Arc<DeviceIdentity>,
        device_name: String,
        relays: &RelayPolicy,
        windows: QuicWindows,
        loopback: bool,
        ready: mpsc::Sender<AuthenticatedSession>,
    ) -> Result<Self, TransportError> {
        let builder = match relays {
            RelayPolicy::Public => Endpoint::builder(presets::N0),
            RelayPolicy::Disabled => {
                Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled)
            }
            RelayPolicy::Custom(urls) | RelayPolicy::Only(urls) => {
                let urls = urls
                    .iter()
                    .map(|url| url.parse::<RelayUrl>().map_err(TransportError::quic))
                    .collect::<Result<Vec<_>, _>>()?;
                let builder =
                    Endpoint::builder(presets::Minimal).relay_mode(RelayMode::custom(urls));
                if matches!(relays, RelayPolicy::Only(_)) {
                    builder.clear_ip_transports()
                } else {
                    builder
                }
            }
        };
        let endpoint = builder
            .secret_key(SecretKey::from_bytes(identity.seed()))
            .alpns(vec![ALPN.to_vec(), BOND_ALPN.to_vec()])
            .transport_config(transport_config(windows, loopback)?)
            .bind()
            .await
            .map_err(TransportError::quic)?;
        tokio::spawn(accept_loop(
            endpoint.clone(),
            identity.clone(),
            device_name.clone(),
            ready,
        ));
        Ok(Self {
            endpoint,
            identity,
            device_name,
            relays: relays.clone(),
            windows,
            started: Instant::now(),
        })
    }

    /// Direct addresses and relay to advertise. Waits for a relay only during
    /// the first seconds after the start.
    pub async fn advertised(&self) -> (Vec<SocketAddr>, Option<String>) {
        if self.relays != RelayPolicy::Disabled
            && tokio::time::timeout_at((self.started + RELAY_WAIT).into(), self.endpoint.online())
                .await
                .is_err()
        {
            tracing::warn!("no relay reachable; advertising direct addresses only");
        }
        // Right after the start, the endpoint may not have listed its own
        // addresses yet. A ticket without any route would be useless.
        let mut watcher = self.endpoint.watch_addr();
        let mut addr = watcher.get();
        let routes = async {
            while addr.is_empty() {
                match watcher.updated().await {
                    Ok(next) => addr = next,
                    Err(_disconnected) => break,
                }
            }
        };
        let _ = tokio::time::timeout(ADDRESS_WAIT, routes).await;
        let relay = addr.relay_urls().next().map(ToString::to_string);
        (addr.ip_addrs().copied().collect(), relay)
    }

    /// Waits for the network probes of the endpoint and summarizes them.
    pub async fn diagnose(&self) -> QuicDiagnosis {
        let mut diagnosis = QuicDiagnosis {
            relay_url: None,
            relay_connected: false,
            relay_rtt: None,
            nat: NatMapping::Unknown,
            public_v4: None,
            public_v6: None,
            captive_portal: false,
        };
        if self.relays == RelayPolicy::Disabled {
            return diagnosis;
        }
        let mut reports = self.endpoint.net_report();
        let probes = async {
            self.endpoint.online().await;
            reports.initialized().await
        };
        // Without internet access there is no first report.
        let report = tokio::time::timeout(PROBE_WAIT, probes).await.ok();
        for status in self.endpoint.home_relay_status().get() {
            diagnosis.relay_url = Some(status.url().to_string());
            diagnosis.relay_connected |= status.is_connected();
        }
        let Some(report) = report.or_else(|| self.endpoint.net_report().get()) else {
            return diagnosis;
        };
        diagnosis.public_v4 = report.global_v4.map(SocketAddr::V4);
        diagnosis.public_v6 = report.global_v6.map(SocketAddr::V6);
        diagnosis.captive_portal = report.captive_portal == Some(true);
        diagnosis.relay_rtt = report
            .relay_latency
            .iter()
            .filter(|(_, url, _)| Some(url.to_string()) == diagnosis.relay_url)
            .map(|(_, _, latency)| latency)
            .min();
        let own = nic::adapters();
        let is_own = |addr: Option<SocketAddr>| {
            addr.is_some_and(|addr| own.iter().any(|adapter| adapter.address == addr.ip()))
        };
        let varies = [
            report.mapping_varies_by_dest_ipv4,
            report.mapping_varies_by_dest_ipv6,
        ];
        diagnosis.nat = if !report.udp_v4 && !report.udp_v6 {
            NatMapping::UdpBlocked
        } else if is_own(diagnosis.public_v4) {
            NatMapping::Open
        } else if varies[0].or(varies[1]) == Some(true) {
            NatMapping::PerPeer
        } else if varies[0].or(varies[1]) == Some(false) {
            NatMapping::Consistent
        } else {
            NatMapping::Unknown
        };
        diagnosis
    }

    /// Ports of the locally bound UDP sockets.
    pub fn bound_sockets(&self) -> Vec<SocketAddr> {
        self.endpoint.bound_sockets()
    }

    pub async fn connect(&self, peer: &PeerAddr) -> Result<AuthenticatedSession, TransportError> {
        self.dial(&self.endpoint, ALPN, peer).await
    }

    async fn dial(
        &self,
        endpoint: &Endpoint,
        alpn: &[u8],
        peer: &PeerAddr,
    ) -> Result<AuthenticatedSession, TransportError> {
        let device_id = peer
            .device_id
            .ok_or_else(|| TransportError::Unreachable("QUIC needs the peer's device id".into()))?;
        let id = EndpointId::from_bytes(&device_id.0).map_err(TransportError::quic)?;
        let mut addr =
            EndpointAddr::from_parts(id, peer.quic_addrs.iter().copied().map(TransportAddr::Ip));
        if let Some(url) = &peer.relay_url {
            addr = addr.with_relay_url(url.parse().map_err(TransportError::quic)?);
        }
        let connecting = endpoint.connect(addr, alpn);
        let connection = tokio::time::timeout(CONNECT_TIMEOUT, connecting)
            .await
            .map_err(|_| TransportError::Timeout("connecting over QUIC"))?
            .map_err(TransportError::quic)?;
        let (send, recv) = connection.open_bi().await.map_err(TransportError::quic)?;
        establish(
            connection,
            send,
            recv,
            HandshakeRole::Dialer,
            &self.identity,
            &self.device_name,
        )
        .await
    }

    /// An endpoint of its own on `network`. It has another name, because a
    /// relay knows only one connection for each name.
    pub async fn extra(&self, network: ExtraNetwork) -> Result<ExtraEndpoint, TransportError> {
        let relay_mode = match &self.relays {
            RelayPolicy::Public => RelayMode::Default,
            RelayPolicy::Disabled => RelayMode::Disabled,
            RelayPolicy::Custom(urls) => RelayMode::custom(
                urls.iter()
                    .map(|url| url.parse::<RelayUrl>().map_err(TransportError::quic))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            RelayPolicy::Only(_) => return Err(TransportError::Disabled("direct QUIC")),
        };
        let mut builder = Endpoint::builder(presets::Minimal)
            .relay_mode(relay_mode)
            .secret_key(SecretKey::generate())
            .transport_config(transport_config(self.windows, false)?);
        if let ExtraNetwork::Address(address) = network {
            builder = builder
                .clear_ip_transports()
                .bind_addr(SocketAddr::new(address, 0))
                .map_err(TransportError::quic)?;
        }
        let endpoint = builder.bind().await.map_err(TransportError::quic)?;
        let extra = ExtraEndpoint { endpoint, network };
        extra.tie()?;
        Ok(extra)
    }

    /// One more connection to a device, through another network. Fails unless
    /// it becomes direct: a relay would be reached through the usual network.
    pub async fn connect_extra(
        &self,
        extra: &ExtraEndpoint,
        peer: &PeerAddr,
    ) -> Result<AuthenticatedSession, TransportError> {
        extra.tie()?;
        let session = self.dial(&extra.endpoint, BOND_ALPN, peer).await?;
        let started = Instant::now();
        while session.session.path().kind != TransportKind::QuicDirect {
            if started.elapsed() > DIRECT_WAIT {
                session.session.close();
                return Err(TransportError::Unreachable("no direct way".into()));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Ok(session)
    }

    pub async fn shutdown(&self) {
        self.endpoint.close().await;
    }
}

/// See [`IrohQuicTransport::extra`].
#[derive(Debug)]
pub struct ExtraEndpoint {
    endpoint: Endpoint,
    network: ExtraNetwork,
}

impl ExtraEndpoint {
    /// Sockets are replaced when networks change, so this is repeated.
    pub fn tie(&self) -> Result<(), TransportError> {
        let bound = self.endpoint.bound_sockets();
        match extra::tie(&self.network, &bound) {
            Ok(0) => Err(TransportError::Unreachable("no socket to tie".into())),
            Ok(_) => Ok(()),
            Err(error) => Err(TransportError::quic(error)),
        }
    }

    pub async fn close(&self) {
        self.endpoint.close().await;
    }
}

async fn establish(
    connection: Connection,
    send: SendStream,
    recv: RecvStream,
    role: HandshakeRole,
    identity: &DeviceIdentity,
    device_name: &str,
) -> Result<AuthenticatedSession, TransportError> {
    // A cancel must not wait behind megabytes of file data.
    send.set_priority(1).map_err(TransportError::quic)?;
    let (mut tx, mut rx) = (ControlTx::new(send), ControlRx::new(recv));
    let mut binding: Digest = [0; 32];
    connection
        .export_keying_material(&mut binding, EXPORTER_LABEL, b"")
        .map_err(|_| TransportError::quic("key export failed"))?;
    // The QUIC handshake already proved this identity; both must agree. Only
    // a device that called through another network has a temporary one there.
    let is_extra = role == HandshakeRole::Listener && connection.alpn() == BOND_ALPN;
    let remote = starlink_protocol::DeviceId(*connection.remote_id().as_bytes());
    let peer = authenticate(
        identity,
        device_name,
        role,
        binding,
        (!is_extra).then_some(remote),
        &mut tx,
        &mut rx,
    )
    .await?;
    if tracing::enabled!(tracing::Level::DEBUG) {
        tokio::spawn(report(connection.weak_handle()));
    }
    Ok(AuthenticatedSession {
        session: Arc::new(QuicSession {
            connection,
            opened: AtomicI32::new(0),
            last_path: Mutex::new(PathInfo {
                kind: TransportKind::QuicRelay,
                remote: "connecting".to_owned(),
                local: None,
                rtt: None,
            }),
        }),
        control_tx: tx,
        control_rx: rx,
        peer,
        role,
    })
}

async fn accept_loop(
    endpoint: Endpoint,
    identity: Arc<DeviceIdentity>,
    device_name: String,
    ready: mpsc::Sender<AuthenticatedSession>,
) {
    let slots = Arc::new(Semaphore::new(MAX_PENDING));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            incoming.refuse();
            continue;
        };
        let (identity, name, ready) = (identity.clone(), device_name.clone(), ready.clone());
        tokio::spawn(async move {
            let _slot = slot;
            let opening = async {
                let connection = incoming
                    .accept()
                    .map_err(TransportError::quic)?
                    .await
                    .map_err(TransportError::quic)?;
                if connection.alpn() != ALPN && connection.alpn() != BOND_ALPN {
                    return Err(ProtocolError::AuthFailed("unexpected ALPN").into());
                }
                let (send, recv) = connection.accept_bi().await.map_err(TransportError::quic)?;
                establish(
                    connection,
                    send,
                    recv,
                    HandshakeRole::Listener,
                    &identity,
                    &name,
                )
                .await
            };
            match tokio::time::timeout(HANDSHAKE_TIMEOUT * 2, opening).await {
                Ok(Ok(session)) => {
                    let _ = ready.send(session).await;
                }
                Ok(Err(error)) => tracing::debug!(%error, "rejected QUIC connection"),
                Err(_) => tracing::debug!("QUIC handshake timed out"),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jumbo_packets_are_probed_only_where_an_adapter_can_send_them() {
        assert_eq!(mtu_limit(None), 1_472);
        assert_eq!(mtu_limit(Some(1_500)), 1_472);
        assert_eq!(mtu_limit(Some(1_280)), 1_472);
        assert_eq!(mtu_limit(Some(9_000)), 8_952);
        assert_eq!(mtu_limit(Some(65_536)), 8_952);
    }
}
