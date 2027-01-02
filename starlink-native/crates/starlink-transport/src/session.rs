use std::{fmt, net::SocketAddr, sync::Arc, time::Duration};

use async_trait::async_trait;
use starlink_protocol::{DeviceId, DeviceIdentity, Digest, Handshake, HandshakeRole, PeerAuth};

use crate::{ControlRx, ControlTx, LaneRx, LaneTx, TransportError};

pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Label of the TLS exporter value that ties the handshake to one connection.
pub(crate) const EXPORTER_LABEL: &[u8] = b"EXPORTER-starlink-channel-binding-v1";

/// Which engines may be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TransportMode {
    /// Race both; prefer LAN TCP whenever it is reachable.
    #[default]
    Auto,
    LanTcpOnly,
    QuicOnly,
}

/// The route a session currently uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportKind {
    LanTcp,
    QuicDirect,
    QuicRelay,
}

impl fmt::Display for TransportKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::LanTcp => "LAN Kernel TCP",
            Self::QuicDirect => "QUIC Direct P2P",
            Self::QuicRelay => "QUIC Relay",
        })
    }
}

/// Which relay servers help when no direct path exists. Relays only ever see
/// ciphertext.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum RelayPolicy {
    /// The public relays operated by n0, the authors of `iroh`.
    #[default]
    Public,
    /// Your own relay servers.
    Custom(Vec<String>),
    /// Everything through your own relay servers, never directly. The other
    /// device does not learn this device's address.
    Only(Vec<String>),
    /// Direct connections only.
    Disabled,
}

/// Whether `url` can name a relay.
pub fn is_relay_url(url: &str) -> bool {
    url.parse::<iroh::RelayUrl>().is_ok()
}

/// Everything known about how to reach a device.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PeerAddr {
    /// Required for QUIC, and pins the identity for TCP.
    pub device_id: Option<DeviceId>,
    pub lan_addrs: Vec<SocketAddr>,
    pub quic_addrs: Vec<SocketAddr>,
    pub relay_url: Option<String>,
}

/// Snapshot of the active route.
#[derive(Debug, Clone, PartialEq)]
pub struct PathInfo {
    pub kind: TransportKind,
    pub remote: String,
    /// Address of this device that the connection uses, where it has just one.
    pub local: Option<SocketAddr>,
    /// Known for QUIC; TCP sessions measure it on the control stream.
    pub rtt: Option<Duration>,
}

/// Counters of one connection, from its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Losses {
    /// Times the sender slowed down because of the network.
    pub congestion_events: u64,
    pub lost_packets: u64,
}

/// One authenticated connection to a peer, whichever engine carries it.
#[async_trait]
pub trait TransportSession: Send + Sync + fmt::Debug {
    /// The active route right now. QUIC may migrate between routes.
    fn path(&self) -> PathInfo;

    /// Next data lane for sending, or `None` when there will be no more.
    async fn next_send_lane(&self) -> Result<Option<LaneTx>, TransportError>;

    /// Next incoming data lane, or `None` when there will be no more.
    async fn next_recv_lane(&self) -> Result<Option<LaneRx>, TransportError>;

    /// What the network did to our packets so far, where the engine knows.
    fn losses(&self) -> Option<Losses>;

    /// Everything that came in so far, in bytes, where the engine knows. Also
    /// counts what cannot be read yet because something before it is missing.
    fn received(&self) -> Option<u64>;

    /// Drops the connection without waiting for the peer.
    fn close(&self);
}

/// A session whose peer has proven its device identity.
pub struct AuthenticatedSession {
    pub session: Arc<dyn TransportSession>,
    pub control_tx: ControlTx,
    pub control_rx: ControlRx,
    pub peer: PeerAuth,
    pub role: HandshakeRole,
}

impl fmt::Debug for AuthenticatedSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthenticatedSession")
            .field("session", &self.session)
            .field("peer", &self.peer)
            .field("role", &self.role)
            .finish_non_exhaustive()
    }
}

/// Runs the identity handshake on a fresh control stream.
pub(crate) async fn authenticate(
    identity: &DeviceIdentity,
    device_name: &str,
    role: HandshakeRole,
    channel_binding: Digest,
    expected_peer: Option<DeviceId>,
    tx: &mut ControlTx,
    rx: &mut ControlRx,
) -> Result<PeerAuth, TransportError> {
    let exchange = async {
        let handshake = Handshake::new(identity, role, channel_binding, device_name)?;
        tx.send(handshake.hello()).await?;
        let peer_hello = rx.recv().await?;
        tx.send(&handshake.challenge()).await?;
        let peer_challenge = rx.recv().await?;
        let (verify, pending) =
            handshake.verify_challenge(&peer_hello, &peer_challenge, expected_peer)?;
        tx.send(&verify).await?;
        let peer = pending.finish(&rx.recv().await?)?;
        rx.authenticated();
        Ok(peer)
    };
    tokio::time::timeout(HANDSHAKE_TIMEOUT, exchange)
        .await
        .map_err(|_| TransportError::Timeout("authenticating the peer"))?
}
