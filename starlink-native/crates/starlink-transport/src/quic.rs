use std::{net::SocketAddr, sync::Arc, time::Duration};

use async_trait::async_trait;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, TransportAddr,
    endpoint::{Connection, IdleTimeout, MtuDiscoveryConfig, QuicTransportConfig, VarInt, presets},
};
use starlink_protocol::{ALPN, DeviceIdentity, Digest, HandshakeRole, ProtocolError};
use tokio::sync::{Semaphore, mpsc};

use crate::{
    AuthenticatedSession, ControlRx, ControlTx, LaneRx, LaneTx, MAX_LANES, PathInfo, PeerAddr,
    RelayPolicy, TransportError, TransportKind, TransportSession,
    session::{EXPORTER_LABEL, HANDSHAKE_TIMEOUT, authenticate},
};

const STREAM_WINDOW: u32 = 32 * 1024 * 1024;
const CONNECTION_WINDOW: u32 = 64 * 1024 * 1024;
const IDLE_TIMEOUT_MS: u32 = 15_000;
/// Finds jumbo frames where the path supports them; discovery falls back by itself.
const MAX_MTU: u16 = 8_952;
const MAX_PENDING: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a new ticket waits for a relay assignment.
const RELAY_WAIT: Duration = Duration::from_secs(5);

/// Session over one `iroh` connection.
#[derive(Debug)]
pub struct QuicSession {
    connection: Connection,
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
            Some(path) => PathInfo {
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
                rtt: Some(path.rtt()),
            },
            None => PathInfo {
                kind: TransportKind::QuicRelay,
                remote: "migrating".to_owned(),
                rtt: None,
            },
        }
    }

    async fn open_send_lanes(&self, lanes: usize) -> Result<Vec<LaneTx>, TransportError> {
        let mut opened = Vec::with_capacity(lanes);
        for _ in 0..lanes.clamp(1, MAX_LANES) {
            let stream = self
                .connection
                .open_uni()
                .await
                .map_err(TransportError::quic)?;
            opened.push(LaneTx::Quic(stream));
        }
        Ok(opened)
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
    relays_enabled: bool,
}

fn transport_config() -> Result<QuicTransportConfig, TransportError> {
    let mut mtu = MtuDiscoveryConfig::default();
    mtu.upper_bound(MAX_MTU);
    Ok(QuicTransportConfig::builder()
        .stream_receive_window(VarInt::from_u32(STREAM_WINDOW))
        .receive_window(VarInt::from_u32(CONNECTION_WINDOW))
        .send_window(u64::from(CONNECTION_WINDOW))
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
        ready: mpsc::Sender<AuthenticatedSession>,
    ) -> Result<Self, TransportError> {
        let builder = match relays {
            RelayPolicy::Public => Endpoint::builder(presets::N0),
            RelayPolicy::Disabled => {
                Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled)
            }
            RelayPolicy::Custom(urls) => {
                let urls = urls
                    .iter()
                    .map(|url| url.parse::<RelayUrl>().map_err(TransportError::quic))
                    .collect::<Result<Vec<_>, _>>()?;
                Endpoint::builder(presets::Minimal).relay_mode(RelayMode::custom(urls))
            }
        };
        let endpoint = builder
            .secret_key(SecretKey::from_bytes(identity.seed()))
            .alpns(vec![ALPN.to_vec()])
            .transport_config(transport_config()?)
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
            relays_enabled: *relays != RelayPolicy::Disabled,
        })
    }

    /// Direct addresses and relay to advertise. Waits briefly for a relay.
    pub async fn advertised(&self) -> (Vec<SocketAddr>, Option<String>) {
        if self.relays_enabled
            && tokio::time::timeout(RELAY_WAIT, self.endpoint.online())
                .await
                .is_err()
        {
            tracing::warn!("no relay reachable; advertising direct addresses only");
        }
        let addr = self.endpoint.addr();
        let relay = addr.relay_urls().next().map(ToString::to_string);
        (addr.ip_addrs().copied().collect(), relay)
    }

    /// Ports of the locally bound UDP sockets.
    pub fn bound_sockets(&self) -> Vec<SocketAddr> {
        self.endpoint.bound_sockets()
    }

    pub async fn connect(&self, peer: &PeerAddr) -> Result<AuthenticatedSession, TransportError> {
        let device_id = peer
            .device_id
            .ok_or_else(|| TransportError::Unreachable("QUIC needs the peer's device id".into()))?;
        let id = EndpointId::from_bytes(&device_id.0).map_err(TransportError::quic)?;
        let mut addr =
            EndpointAddr::from_parts(id, peer.quic_addrs.iter().copied().map(TransportAddr::Ip));
        if let Some(url) = &peer.relay_url {
            addr = addr.with_relay_url(url.parse().map_err(TransportError::quic)?);
        }
        let connecting = self.endpoint.connect(addr, ALPN);
        let connection = tokio::time::timeout(CONNECT_TIMEOUT, connecting)
            .await
            .map_err(|_| TransportError::Timeout("connecting over QUIC"))?
            .map_err(TransportError::quic)?;
        let (send, recv) = connection.open_bi().await.map_err(TransportError::quic)?;
        establish(
            connection,
            ControlTx::new(send),
            ControlRx::new(recv),
            HandshakeRole::Dialer,
            &self.identity,
            &self.device_name,
        )
        .await
    }

    pub async fn shutdown(&self) {
        self.endpoint.close().await;
    }
}

async fn establish(
    connection: Connection,
    mut tx: ControlTx,
    mut rx: ControlRx,
    role: HandshakeRole,
    identity: &DeviceIdentity,
    device_name: &str,
) -> Result<AuthenticatedSession, TransportError> {
    let mut binding: Digest = [0; 32];
    connection
        .export_keying_material(&mut binding, EXPORTER_LABEL, b"")
        .map_err(|_| TransportError::quic("key export failed"))?;
    let remote = starlink_protocol::DeviceId(*connection.remote_id().as_bytes());
    let peer = authenticate(
        identity,
        device_name,
        role,
        binding,
        // The QUIC handshake already proved this identity; both must agree.
        Some(remote),
        &mut tx,
        &mut rx,
    )
    .await?;
    Ok(AuthenticatedSession {
        session: Arc::new(QuicSession { connection }),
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
                if connection.alpn() != ALPN {
                    return Err(ProtocolError::AuthFailed("unexpected ALPN").into());
                }
                let (send, recv) = connection.accept_bi().await.map_err(TransportError::quic)?;
                establish(
                    connection,
                    ControlTx::new(send),
                    ControlRx::new(recv),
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
