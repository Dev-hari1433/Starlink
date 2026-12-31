use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, PoisonError},
};

use mdns_sd::{IfKind, IfPredicate, ResolvedService, ServiceDaemon, ServiceEvent, ServiceInfo};
use starlink_protocol::{DeviceId, PROTOCOL_VERSION};
use tokio::sync::broadcast;

use crate::{DiscoveryError, PairingCode, nic};

/// DNS-SD service type.
pub const SERVICE_TYPE: &str = "_starlink._tcp.local.";
const EVENT_BACKLOG: usize = 64;
/// TXT values are limited to 255 bytes including the key.
const MAX_NAME_BYTES: usize = 100;

/// What this device announces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Advertisement {
    pub device_id: DeviceId,
    pub device_name: String,
    pub lan_port: Option<u16>,
    pub quic_port: Option<u16>,
    /// Present while a share waits under a 6-character code.
    pub code: Option<PairingCode>,
}

/// A device seen on the local network. Unauthenticated until connected to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NearbyPeer {
    pub device_id: DeviceId,
    pub name: String,
    pub lan_addrs: Vec<SocketAddr>,
    pub quic_addrs: Vec<SocketAddr>,
    pub protocol_version: u16,
    pub code_tag: Option<String>,
}

/// Live changes of the nearby list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryEvent {
    PeerDiscovered(NearbyPeer),
    PeerUpdated(NearbyPeer),
    PeerLost(DeviceId),
}

type PeerMap = Arc<Mutex<HashMap<String, NearbyPeer>>>;

/// mDNS-SD advertiser and browser.
pub struct Discovery {
    daemon: ServiceDaemon,
    peers: PeerMap,
    events: broadcast::Sender<DiscoveryEvent>,
    advertised: Mutex<Option<String>>,
}

impl std::fmt::Debug for Discovery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Discovery").finish_non_exhaustive()
    }
}

fn mdns(error: mdns_sd::Error) -> DiscoveryError {
    DiscoveryError::Mdns(error.to_string())
}

impl Discovery {
    /// Starts browsing. `own_id` is filtered from the results.
    pub fn start(own_id: DeviceId) -> Result<Self, DiscoveryError> {
        let daemon = ServiceDaemon::new().map_err(mdns)?;
        // Asked again whenever the set of adapters changes.
        let unusable = IfPredicate::new(|interface| {
            let ip = interface.ip();
            !nic::adapters()
                .iter()
                .any(|adapter| adapter.address == ip && adapter.is_usable())
        });
        daemon
            .disable_interface(IfKind::Predicate(unusable))
            .map_err(mdns)?;
        let receiver = daemon.browse(SERVICE_TYPE).map_err(mdns)?;
        let (events, _) = broadcast::channel(EVENT_BACKLOG);
        let peers = PeerMap::default();
        let (map, sender) = (peers.clone(), events.clone());
        tokio::spawn(async move {
            while let Ok(event) = receiver.recv_async().await {
                if let Some(change) = apply(&map, own_id, event) {
                    // Nobody listening is fine; the map stays current.
                    let _ = sender.send(change);
                }
            }
        });
        Ok(Self {
            daemon,
            peers,
            events,
            advertised: Mutex::new(None),
        })
    }

    /// Announces this device, replacing any earlier announcement.
    pub fn advertise(&self, advertisement: &Advertisement) -> Result<(), DiscoveryError> {
        let id = advertisement.device_id.to_string();
        let instance: String = id.chars().take(16).collect();
        let mut name = advertisement.device_name.clone();
        while name.len() > MAX_NAME_BYTES {
            name.pop();
        }
        let mut properties = HashMap::from([
            ("id".to_owned(), id),
            ("v".to_owned(), PROTOCOL_VERSION.to_string()),
            ("n".to_owned(), name),
        ]);
        if let Some(port) = advertisement.lan_port {
            properties.insert("t".to_owned(), port.to_string());
        }
        if let Some(port) = advertisement.quic_port {
            properties.insert("q".to_owned(), port.to_string());
        }
        if let Some(code) = &advertisement.code {
            properties.insert("c".to_owned(), code.tag());
        }
        let port = advertisement
            .lan_port
            .or(advertisement.quic_port)
            .unwrap_or_default();
        let host = format!("starlink-{instance}.local.");
        let service = ServiceInfo::new(SERVICE_TYPE, &instance, &host, "", port, properties)
            .map_err(mdns)?
            .enable_addr_auto();
        let fullname = service.get_fullname().to_owned();
        self.daemon.register(service).map_err(mdns)?;
        *self
            .advertised
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(fullname);
        Ok(())
    }

    /// Withdraws the announcement.
    pub fn stop_advertising(&self) {
        let name = self
            .advertised
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(name) = name
            && let Err(error) = self.daemon.unregister(&name)
        {
            tracing::debug!(%error, "cannot withdraw mDNS record");
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DiscoveryEvent> {
        self.events.subscribe()
    }

    pub fn peers(&self) -> Vec<NearbyPeer> {
        let peers = self.peers.lock().unwrap_or_else(PoisonError::into_inner);
        peers.values().cloned().collect()
    }

    /// The nearby device currently sharing under `code`.
    pub fn find_by_code(&self, code: &PairingCode) -> Option<NearbyPeer> {
        let tag = code.tag();
        self.peers()
            .into_iter()
            .find(|peer| peer.code_tag.as_deref() == Some(tag.as_str()))
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        self.stop_advertising();
        let _ = self.daemon.shutdown();
    }
}

fn apply(peers: &PeerMap, own_id: DeviceId, event: ServiceEvent) -> Option<DiscoveryEvent> {
    let mut peers = peers.lock().unwrap_or_else(PoisonError::into_inner);
    match event {
        ServiceEvent::ServiceResolved(service) => {
            let peer = parse(&service)?;
            if peer.device_id == own_id {
                return None;
            }
            match peers.insert(service.fullname, peer.clone()) {
                None => Some(DiscoveryEvent::PeerDiscovered(peer)),
                Some(previous) if previous != peer => Some(DiscoveryEvent::PeerUpdated(peer)),
                Some(_) => None,
            }
        }
        ServiceEvent::ServiceRemoved(_, fullname) => peers
            .remove(&fullname)
            .map(|peer| DiscoveryEvent::PeerLost(peer.device_id)),
        _ => None,
    }
}

fn parse(service: &ResolvedService) -> Option<NearbyPeer> {
    let text = |key: &str| service.txt_properties.get_property_val_str(key);
    let port = |key: &str| text(key).and_then(|value| value.parse::<u16>().ok());
    let mut ips: Vec<IpAddr> = service
        .addresses
        .iter()
        .map(mdns_sd::ScopedIp::to_ip_addr)
        .filter(|ip| match ip {
            IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
            // Link-local IPv6 needs an interface scope that does not survive here.
            IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unicast_link_local(),
        })
        .collect();
    ips.sort();
    let sockets = |port: Option<u16>| {
        port.map(|port| ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect())
            .unwrap_or_default()
    };
    Some(NearbyPeer {
        device_id: text("id")?.parse().ok()?,
        name: text("n")?.chars().filter(|c| !c.is_control()).collect(),
        lan_addrs: sockets(port("t")),
        quic_addrs: sockets(port("q")),
        protocol_version: port("v")?,
        code_tag: text("c").map(str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn devices_find_each_other() -> Result<(), DiscoveryError> {
        let (alice, bob) = (DeviceId([0xA1; 32]), DeviceId([0xB0; 32]));
        let code = PairingCode::random()?;
        let browser = Discovery::start(alice)?;
        let mut events = browser.subscribe();
        let announcer = Discovery::start(bob)?;
        let mut advertisement = Advertisement {
            device_id: bob,
            device_name: "Bob's laptop".into(),
            lan_port: Some(4242),
            quic_port: Some(4343),
            code: Some(code.clone()),
        };
        announcer.advertise(&advertisement)?;
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(10), events.recv())
                .await
                .map_err(|_| DiscoveryError::Mdns("no event".into()))?
                .map_err(|error| DiscoveryError::Mdns(error.to_string()))
        };
        let DiscoveryEvent::PeerDiscovered(peer) = next().await? else {
            return Err(DiscoveryError::Mdns("expected discovery".into()));
        };
        assert_eq!((peer.device_id, peer.name.as_str()), (bob, "Bob's laptop"));
        assert!(peer.lan_addrs.iter().all(|addr| addr.port() == 4242));
        assert!(!peer.lan_addrs.is_empty());
        let adapters = nic::adapters();
        assert!(peer.lan_addrs.iter().all(|addr| {
            adapters
                .iter()
                .any(|adapter| adapter.address == addr.ip() && adapter.is_usable())
        }));
        assert_eq!(browser.find_by_code(&code).map(|p| p.device_id), Some(bob));
        advertisement.code = None;
        announcer.advertise(&advertisement)?;
        while browser.find_by_code(&code).is_some() {
            next().await?;
        }
        drop(announcer);
        while next().await? != DiscoveryEvent::PeerLost(bob) {}
        Ok(())
    }
}
