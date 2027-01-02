use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use starlink_discovery::nic::{self, Medium, NetworkAdapter};
use starlink_protocol::{DeviceId, DeviceIdentity};
use tokio::sync::mpsc;

use crate::{
    AuthenticatedSession, ExtraNetwork, PeerAddr, RelayPolicy, TransportError, TransportMode, adb,
    quic::{ExtraEndpoint, IrohQuicTransport, QuicDiagnosis, QuicWindows},
    tcp::LanTcpTransport,
};

/// If QUIC wins the race, LAN TCP still gets this long to take over when both
/// devices are on the same network.
const LAN_PRIORITY: Duration = Duration::from_millis(1500);
/// The same when only a routed local network could connect them.
const LAN_GRACE: Duration = Duration::from_millis(500);
/// Sessions authenticated but not yet picked up by the application.
const READY_BACKLOG: usize = 16;

/// How this device takes part in the network.
#[derive(Debug, Clone)]
pub struct RouterConfig {
    pub device_name: String,
    /// Which engines listen; `Auto` runs both.
    pub mode: TransportMode,
    /// `0` picks a free port.
    pub lan_port: u16,
    pub relays: RelayPolicy,
    pub quic_windows: QuicWindows,
    /// Also advertise loopback addresses, for peers on the same machine.
    pub advertise_loopback: bool,
}

/// Result of dialing a peer.
#[derive(Debug)]
pub struct Dialed {
    pub session: AuthenticatedSession,
    /// The peer is on this same network, but its LAN port did not answer.
    pub lan_blocked: bool,
}

/// Owns both engines and chooses one per connection.
#[derive(Debug)]
pub struct TransportRouter {
    config: RouterConfig,
    tcp: Option<LanTcpTransport>,
    quic: Option<IrohQuicTransport>,
}

impl TransportRouter {
    /// Starts the configured engines. Authenticated incoming sessions of either
    /// engine arrive on the returned channel.
    pub async fn bind(
        identity: Arc<DeviceIdentity>,
        config: RouterConfig,
    ) -> Result<(Self, mpsc::Receiver<AuthenticatedSession>), TransportError> {
        crate::install_crypto_provider();
        let (ready_tx, ready_rx) = mpsc::channel(READY_BACKLOG);
        let tcp = if config.mode == TransportMode::QuicOnly {
            None
        } else {
            let transport = LanTcpTransport::bind(
                identity.clone(),
                config.device_name.clone(),
                config.lan_port,
                ready_tx.clone(),
            );
            Some(transport.await?)
        };
        let quic = if config.mode == TransportMode::LanTcpOnly {
            None
        } else {
            let transport = IrohQuicTransport::bind(
                identity,
                config.device_name.clone(),
                &config.relays,
                config.quic_windows,
                config.advertise_loopback,
                ready_tx,
            );
            Some(transport.await?)
        };
        Ok((Self { config, tcp, quic }, ready_rx))
    }

    pub fn lan_port(&self) -> Option<u16> {
        self.tcp.as_ref().map(LanTcpTransport::port)
    }

    /// Local UDP port of the QUIC engine.
    pub fn quic_port(&self) -> Option<u16> {
        let sockets = self.quic.as_ref()?.bound_sockets();
        sockets
            .iter()
            .find(|socket| socket.is_ipv4())
            .or(sockets.first())
            .map(SocketAddr::port)
    }

    /// Addresses where the LAN engine can be reached right now.
    pub fn lan_addrs(&self) -> Vec<SocketAddr> {
        let Some(port) = self.lan_port() else {
            return Vec::new();
        };
        nic::lan_ips(self.config.advertise_loopback)
            .into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect()
    }

    /// Direct QUIC addresses and home relay to put into a ticket.
    pub async fn quic_route(&self) -> (Vec<SocketAddr>, Option<String>) {
        let Some(quic) = &self.quic else {
            return (Vec::new(), None);
        };
        let (mut addrs, relay) = quic.advertised().await;
        let adapters = nic::adapters();
        addrs.retain(|addr| !nic::is_unreachable_own_address(&adapters, addr.ip()));
        if self.config.advertise_loopback {
            for socket in quic.bound_sockets() {
                if socket.is_ipv4() {
                    addrs.push(SocketAddr::from(([127, 0, 0, 1], socket.port())));
                }
            }
        }
        (addrs, relay)
    }

    /// Probes the internet side of this device. `None` when QUIC is disabled.
    pub async fn diagnose(&self) -> Option<QuicDiagnosis> {
        match &self.quic {
            Some(quic) => Some(quic.diagnose().await),
            None => None,
        }
    }

    /// Connects with the preferred engine for this peer.
    pub async fn connect(
        &self,
        peer: &PeerAddr,
        mode: TransportMode,
        lanes: usize,
    ) -> Result<Dialed, TransportError> {
        let unblocked = |session| Dialed {
            session,
            lan_blocked: false,
        };
        match mode {
            TransportMode::LanTcpOnly => self.connect_lan(peer, lanes).await.map(unblocked),
            TransportMode::QuicOnly => self.connect_quic(peer).await.map(unblocked),
            TransportMode::Auto => self.race(peer, lanes).await,
        }
    }

    async fn connect_lan(
        &self,
        peer: &PeerAddr,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        let Some(tcp) = &self.tcp else {
            return Err(TransportError::Disabled("LAN TCP"));
        };
        let adapters = nic::adapters();
        // A public IPv6 address counts only if it is on this very network.
        let addrs: Vec<SocketAddr> = peer
            .lan_addrs
            .iter()
            .filter(|addr| {
                nic::is_private_address(&addr.ip()) || nic::is_neighbor(&adapters, addr.ip())
            })
            .copied()
            .collect();
        tcp.connect(&ranked(&adapters, &addrs), peer.device_id, lanes)
            .await
    }

    async fn connect_quic(&self, peer: &PeerAddr) -> Result<AuthenticatedSession, TransportError> {
        match &self.quic {
            Some(quic) => quic.connect(peer).await,
            None => Err(TransportError::Disabled("QUIC")),
        }
    }

    /// Dials a peer that could not reach us, at the addresses it sent. Only
    /// devices on this same network are tried.
    pub async fn connect_back(
        &self,
        device_id: DeviceId,
        addrs: &[SocketAddr],
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        let Some(tcp) = &self.tcp else {
            return Err(TransportError::Disabled("LAN TCP"));
        };
        let addrs = self.neighbors(addrs);
        let addrs = ranked(&nic::adapters(), &addrs);
        let connecting = tcp.connect(&addrs, Some(device_id), lanes);
        tokio::time::timeout(LAN_PRIORITY, connecting)
            .await
            .map_err(|_| TransportError::Timeout("connecting back over the LAN"))?
    }

    /// The LAN addresses of this device, grouped by adapter.
    pub fn lan_networks(&self) -> Vec<Vec<SocketAddr>> {
        let Some(port) = self.lan_port() else {
            return Vec::new();
        };
        let mut networks: Vec<(String, Vec<SocketAddr>)> = Vec::new();
        for adapter in nic::adapters() {
            if !adapter.is_usable()
                || (adapter.address.is_ipv4() && !nic::is_private_address(&adapter.address))
            {
                continue;
            }
            let addr = SocketAddr::new(adapter.address, port);
            match networks.iter_mut().find(|(name, _)| *name == adapter.name) {
                Some((_, addrs)) => addrs.push(addr),
                None => networks.push((adapter.name, vec![addr])),
            }
        }
        networks.into_iter().map(|(_, addrs)| addrs).collect()
    }

    /// Ways to the other device that share neither an adapter of this device
    /// nor one of the other with any connection in `used`, given as own and
    /// remote address. `networks` are the peer's [`Self::lan_networks`].
    pub fn spare_routes(
        &self,
        used: &[(IpAddr, IpAddr)],
        networks: &[Vec<SocketAddr>],
    ) -> Vec<(IpAddr, SocketAddr)> {
        spare_routes(&nic::adapters(), used, networks)
    }

    /// One more connection to a device, through a certain adapter.
    pub async fn connect_from(
        &self,
        from: IpAddr,
        addr: SocketAddr,
        device_id: DeviceId,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        let Some(tcp) = &self.tcp else {
            return Err(TransportError::Disabled("LAN TCP"));
        };
        let connecting = tcp.connect_from(from, addr, device_id, lanes);
        tokio::time::timeout(LAN_PRIORITY, connecting)
            .await
            .map_err(|_| TransportError::Timeout("connecting a second network"))?
    }

    /// The same through a phone's USB cable. See [`adb`].
    pub async fn connect_through_cable(
        &self,
        port: u16,
        device_id: DeviceId,
        lanes: usize,
    ) -> Result<AuthenticatedSession, TransportError> {
        let Some(tcp) = &self.tcp else {
            return Err(TransportError::Disabled("LAN TCP"));
        };
        let forwards = tokio::task::spawn_blocking(move || adb::forwards(adb::server(), port))
            .await
            .map_err(TransportError::quic)?
            .map_err(|error| TransportError::Unreachable(error.to_string()))?;
        for forward in &forwards {
            let addrs = [(forward.local, None)];
            let connecting = tcp.connect(&addrs, Some(device_id), lanes);
            if let Ok(Ok(session)) = tokio::time::timeout(LAN_PRIORITY, connecting).await {
                return Ok(session);
            }
        }
        Err(TransportError::Unreachable(
            "not the phone on the cable".into(),
        ))
    }

    /// Prepares connections through a network that is not the default.
    pub async fn extra(&self, network: ExtraNetwork) -> Result<ExtraEndpoint, TransportError> {
        match &self.quic {
            Some(quic) => quic.extra(network).await,
            None => Err(TransportError::Disabled("QUIC")),
        }
    }

    pub async fn connect_extra(
        &self,
        extra: &ExtraEndpoint,
        peer: &PeerAddr,
    ) -> Result<AuthenticatedSession, TransportError> {
        match &self.quic {
            Some(quic) => quic.connect_extra(extra, peer).await,
            None => Err(TransportError::Disabled("QUIC")),
        }
    }

    /// A QUIC connection that stays on the local network, next to TCP.
    pub async fn connect_nearby_quic(
        &self,
        peer: &PeerAddr,
    ) -> Result<AuthenticatedSession, TransportError> {
        let nearby = PeerAddr {
            quic_addrs: self.neighbors(&peer.quic_addrs),
            relay_url: None,
            ..peer.clone()
        };
        if nearby.quic_addrs.is_empty() {
            return Err(TransportError::Unreachable("no nearby address".into()));
        }
        self.connect_quic(&nearby).await
    }

    /// The addresses that are on a network of this device.
    fn neighbors(&self, addrs: &[SocketAddr]) -> Vec<SocketAddr> {
        let adapters = nic::adapters();
        addrs
            .iter()
            .filter(|addr| {
                nic::is_neighbor(&adapters, addr.ip())
                    || (self.config.advertise_loopback && addr.ip().is_loopback())
            })
            .copied()
            .collect()
    }

    /// Runs both engines at once. LAN TCP wins whenever it connects within its
    /// priority window; otherwise the first engine to succeed is used.
    async fn race(&self, peer: &PeerAddr, lanes: usize) -> Result<Dialed, TransportError> {
        let same_network = !self.neighbors(&peer.lan_addrs).is_empty();
        let lan = self.connect_lan(peer, lanes);
        let quic = self.connect_quic(peer);
        tokio::pin!(lan, quic);
        let (session, lan_blocked) = tokio::select! {
            biased;
            result = &mut lan => match result {
                Ok(session) => (session, false),
                Err(lan_error) => {
                    tracing::debug!(%lan_error, "LAN TCP unavailable, falling back to QUIC");
                    let session = quic.await.map_err(|quic_error| {
                        TransportError::Unreachable(format!("LAN: {lan_error}; QUIC: {quic_error}"))
                    })?;
                    (session, same_network)
                }
            },
            result = &mut quic => match result {
                Err(_) => (lan.await?, false),
                Ok(quic_session) => {
                    let window = if same_network { LAN_PRIORITY } else { LAN_GRACE };
                    match tokio::time::timeout(window, lan).await {
                        Ok(Ok(lan_session)) => {
                            quic_session.session.close();
                            (lan_session, false)
                        }
                        _ => (quic_session, same_network),
                    }
                }
            },
        };
        Ok(Dialed {
            session,
            lan_blocked,
        })
    }

    pub async fn shutdown(&self) {
        if let Some(tcp) = &self.tcp {
            tcp.shutdown();
        }
        if let Some(quic) = &self.quic {
            quic.shutdown().await;
        }
    }
}

fn spare_routes(
    adapters: &[NetworkAdapter],
    used: &[(IpAddr, IpAddr)],
    networks: &[Vec<SocketAddr>],
) -> Vec<(IpAddr, SocketAddr)> {
    let used: Vec<(IpAddr, IpAddr)> = used
        .iter()
        .map(|(own, remote)| (own.to_canonical(), remote.to_canonical()))
        .collect();
    let mut taken: Vec<&str> = adapters
        .iter()
        .filter(|adapter| used.iter().any(|(own, _)| *own == adapter.address))
        .map(|adapter| adapter.name.as_str())
        .collect();
    let mut routes = Vec::new();
    for network in networks {
        let in_use = network.iter().any(|addr| {
            used.iter()
                .any(|(_, remote)| *remote == addr.ip().to_canonical())
        });
        if in_use {
            continue;
        }
        let route = network.iter().find_map(|addr| {
            let ip = addr.ip().to_canonical();
            adapters
                .iter()
                .find(|adapter| {
                    adapter.is_usable()
                        && adapter.is_neighbor(ip)
                        && adapter.address != ip
                        && !taken.contains(&adapter.name.as_str())
                })
                .map(|adapter| (adapter, SocketAddr::new(ip, addr.port())))
        });
        if let Some((adapter, addr)) = route {
            taken.push(&adapter.name);
            routes.push((adapter.address, addr));
        }
    }
    routes
}

/// Every address with the medium that leads there.
fn ranked(adapters: &[NetworkAdapter], addrs: &[SocketAddr]) -> Vec<(SocketAddr, Option<Medium>)> {
    // Nothing to sort, and asking Windows for the types takes time.
    if addrs.len() == 1 && adapters.iter().filter(|a| a.is_usable()).count() == 1 {
        return vec![(addrs[0], None)];
    }
    let ips: Vec<IpAddr> = addrs.iter().map(|a| a.ip().to_canonical()).collect();
    addrs
        .iter()
        .copied()
        .zip(nic::media(adapters, &ips))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use starlink_discovery::nic::AdapterKind;

    #[test]
    fn a_second_connection_uses_other_adapters_on_both_sides()
    -> Result<(), std::net::AddrParseError> {
        let adapter = |name: &str, ip: &str, prefix_len| {
            Ok::<_, std::net::AddrParseError>(NetworkAdapter {
                name: name.into(),
                address: ip.parse()?,
                prefix_len,
                kind: AdapterKind::Physical,
            })
        };
        let own = [
            adapter("Wi-Fi", "192.168.1.20", 24)?,
            adapter("Wi-Fi", "fd00::20", 64)?,
            adapter("Ethernet 5", "192.168.42.10", 24)?,
        ];
        let wifi: Vec<SocketAddr> = vec!["192.168.1.7:9".parse()?, "[fd00::7]:9".parse()?];
        let usb: Vec<SocketAddr> = vec!["192.168.42.129:9".parse()?];
        let networks = [wifi, usb.clone()];
        let on_wifi = [("192.168.1.20".parse()?, "192.168.1.7".parse()?)];
        let cable = ("192.168.42.10".parse()?, usb[0]);
        assert_eq!(spare_routes(&own, &on_wifi, &networks), [cable]);
        let on_cable = [(cable.0, usb[0].ip())];
        assert_eq!(
            spare_routes(&own, &on_cable, &networks),
            [("192.168.1.20".parse()?, "192.168.1.7:9".parse()?)]
        );
        let both = [on_wifi[0], on_cable[0]];
        assert_eq!(spare_routes(&own, &both, &networks), []);
        // Two adapters of ours on one network do not double the peer's Wi-Fi.
        let desk = [
            adapter("Wi-Fi", "192.168.1.20", 24)?,
            adapter("Ethernet", "192.168.1.21", 24)?,
        ];
        assert_eq!(spare_routes(&desk, &on_wifi, &networks[..1]), []);
        Ok(())
    }
    use crate::TransportKind;
    use bytes::Bytes;
    use starlink_protocol::{BlockDesc, BlockLayout, DataHeader, hash_block};

    async fn node(
        mode: TransportMode,
    ) -> Result<
        (
            TransportRouter,
            mpsc::Receiver<AuthenticatedSession>,
            DeviceId,
        ),
        TransportError,
    > {
        let identity = Arc::new(DeviceIdentity::generate()?);
        let id = identity.id();
        let config = RouterConfig {
            device_name: "test".into(),
            mode,
            lan_port: 0,
            relays: RelayPolicy::Disabled,
            quic_windows: QuicWindows::default(),
            advertise_loopback: true,
        };
        let (router, ready) = TransportRouter::bind(identity, config).await?;
        Ok((router, ready, id))
    }

    async fn addr_of(router: &TransportRouter, id: DeviceId) -> PeerAddr {
        let (quic_addrs, relay_url) = router.quic_route().await;
        PeerAddr {
            device_id: Some(id),
            lan_addrs: router.lan_addrs(),
            quic_addrs,
            relay_url,
        }
    }

    async fn exchange(
        mode: TransportMode,
        mangle: impl Fn(&mut PeerAddr),
    ) -> Result<TransportKind, TransportError> {
        let (server, mut ready, id) = node(TransportMode::Auto).await?;
        let (client, _keep, client_id) = node(TransportMode::Auto).await?;
        let mut peer = addr_of(&server, id).await;
        mangle(&mut peer);
        let dialed = client.connect(&peer, mode, 2).await?.session;
        let kind = dialed.session.path().kind;
        let accepted = loop {
            let session = ready.recv().await.ok_or(TransportError::Closed)?;
            let same_engine = (session.session.path().kind == TransportKind::LanTcp)
                == (kind == TransportKind::LanTcp);
            if same_engine {
                break session;
            }
        };
        assert_eq!(accepted.peer.device_id, client_id);
        assert_eq!(accepted.peer.transcript, dialed.peer.transcript);
        assert_ne!(accepted.peer.transcript, [0; 32]);

        // The accepting side sends, to prove that lanes work against the dial direction.
        let payload = Bytes::from(vec![7u8; 100_000]);
        let header = DataHeader::for_block(
            &BlockDesc {
                index: 0,
                payload_len: payload.len() as u32,
                layout: BlockLayout::File {
                    file_id: 0,
                    offset: 0,
                },
            },
            false,
        );
        let mut lanes = Vec::new();
        while lanes.len() < 2
            && let Some(lane) = accepted.session.next_send_lane().await?
        {
            lanes.push(lane);
        }
        assert_eq!(lanes.len(), 2);
        lanes[0]
            .send_block(&header, payload.clone(), &hash_block(&payload))
            .await?;
        for lane in &mut lanes {
            lane.finish().await?;
        }
        let mut blocks = 0;
        for _ in 0..2 {
            let Some(mut lane) = dialed.session.next_recv_lane().await? else {
                break;
            };
            while let Some(got) = lane.recv_header().await? {
                let mut out = vec![0; got.payload_len as usize];
                let digest = lane.recv_payload(&mut out, &Default::default()).await?;
                assert_eq!((got, digest), (header, hash_block(&out)));
                blocks += 1;
            }
        }
        assert_eq!(blocks, 1);
        Ok(kind)
    }

    #[tokio::test]
    async fn lan_and_quic_sessions_carry_blocks() -> Result<(), TransportError> {
        let lan = exchange(TransportMode::LanTcpOnly, |_| {}).await?;
        assert_eq!(lan, TransportKind::LanTcp);
        let quic = exchange(TransportMode::QuicOnly, |_| {}).await?;
        assert_eq!(quic, TransportKind::QuicDirect);
        Ok(())
    }

    #[tokio::test]
    async fn an_impostor_on_the_lan_is_not_used() -> Result<(), TransportError> {
        // The LAN address belongs to a different device than the ticket names.
        let (impostor, _ready, _) = node(TransportMode::LanTcpOnly).await?;
        let addrs = impostor.lan_addrs();
        let kind = exchange(TransportMode::Auto, |peer| peer.lan_addrs = addrs.clone()).await?;
        assert_eq!(kind, TransportKind::QuicDirect);
        Ok(())
    }
}
