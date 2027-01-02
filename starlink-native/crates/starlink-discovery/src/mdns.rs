use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use mdns_sd::{IfKind, IfPredicate, ResolvedService, ServiceDaemon, ServiceEvent, ServiceInfo};
use starlink_protocol::{DeviceId, PROTOCOL_VERSION};
use tokio::sync::broadcast;
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::{
    BEACON_PORT, CodeKind, DiscoveryError, PairingCode,
    beacon::Beacon,
    nic,
    registry::{Announcement, MAX_CODES, MAX_NAME_BYTES, Registry},
};

/// DNS-SD service type.
pub const SERVICE_TYPE: &str = "_starlink._tcp.local.";

/// What this device announces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Advertisement {
    pub device_id: DeviceId,
    pub device_name: String,
    pub lan_port: Option<u16>,
    pub quic_port: Option<u16>,
    /// Codes that this device shows right now, newest first.
    pub codes: Vec<(CodeKind, PairingCode)>,
}

/// A device seen on the local network. Unauthenticated until connected to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NearbyPeer {
    pub device_id: DeviceId,
    pub name: String,
    pub lan_addrs: Vec<SocketAddr>,
    pub quic_addrs: Vec<SocketAddr>,
    pub protocol_version: u16,
    /// See [`CodeKind::announce`].
    pub codes: Vec<String>,
}

/// Live changes of the nearby list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryEvent {
    PeerDiscovered(NearbyPeer),
    PeerUpdated(NearbyPeer),
    PeerLost(DeviceId),
}

/// Ways to look for devices on the local network.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiscoveryOptions {
    pub mdns: bool,
    /// UDP port for questions and answers without mDNS. `None` turns them off.
    pub beacon_port: Option<u16>,
    /// Also find devices on this same machine.
    pub loopback: bool,
}

impl Default for DiscoveryOptions {
    fn default() -> Self {
        Self {
            mdns: true,
            beacon_port: Some(BEACON_PORT),
            loopback: false,
        }
    }
}

/// Announces this device on the local network and keeps a list of the others.
pub struct Discovery {
    daemon: Option<ServiceDaemon>,
    registry: Arc<Registry>,
    advertised: Mutex<Option<String>>,
    revision: Mutex<u64>,
    _stop_beacon: DropGuard,
}

impl std::fmt::Debug for Discovery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Discovery").finish_non_exhaustive()
    }
}

fn mdns(error: mdns_sd::Error) -> DiscoveryError {
    DiscoveryError::Mdns(error.to_string())
}

/// Somebody waits for a device to show up. Until this is dropped, the local
/// network is searched much harder.
#[derive(Debug)]
pub struct Search<'a>(&'a Discovery);

impl Drop for Search<'_> {
    fn drop(&mut self) {
        self.0.registry.search_ended();
    }
}

impl Discovery {
    /// Starts looking for devices. `own_id` is filtered from the results. Fails
    /// only when no way of looking works.
    pub fn start(own_id: DeviceId, options: DiscoveryOptions) -> Result<Self, DiscoveryError> {
        let registry = Arc::new(Registry::new(own_id));
        let stop = CancellationToken::new();
        let beacon = options.beacon_port.and_then(|port| {
            Beacon::bind(registry.clone(), port, options.loopback)
                .inspect_err(|error| tracing::warn!(%error, "no local search over UDP"))
                .ok()
        });
        let daemon = if options.mdns {
            match browse(&registry) {
                Ok(daemon) => Some(daemon),
                Err(error) if beacon.is_none() => return Err(error),
                Err(error) => {
                    tracing::warn!(%error, "no mDNS; searching over UDP only");
                    None
                }
            }
        } else {
            None
        };
        if let Some(beacon) = beacon {
            tokio::spawn(beacon.run(stop.clone()));
        }
        Ok(Self {
            daemon,
            registry,
            advertised: Mutex::new(None),
            revision: Mutex::new(0),
            _stop_beacon: stop.drop_guard(),
        })
    }

    /// Later than every revision before, also those before a restart.
    fn next_revision(&self) -> u64 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_micros() as u64);
        let mut last = self.revision.lock().unwrap_or_else(PoisonError::into_inner);
        *last = now.max(*last + 1);
        *last
    }

    /// Announces this device, replacing any earlier announcement.
    pub fn advertise(&self, advertisement: &Advertisement) -> Result<(), DiscoveryError> {
        let mut name = advertisement.device_name.clone();
        while name.len() > MAX_NAME_BYTES {
            name.pop();
        }
        let facts = Announcement {
            version: PROTOCOL_VERSION,
            device_id: advertisement.device_id,
            name,
            lan_port: advertisement.lan_port,
            quic_port: advertisement.quic_port,
            codes: advertisement
                .codes
                .iter()
                .take(MAX_CODES)
                .map(|(kind, code)| kind.announce(code))
                .collect(),
            revision: self.next_revision(),
        };
        self.registry.set_own(Some(facts.clone()));
        let Some(daemon) = &self.daemon else {
            return Ok(());
        };
        let id = facts.device_id.to_string();
        let instance: String = id.chars().take(16).collect();
        let mut properties = HashMap::from([
            ("id".to_owned(), id),
            ("v".to_owned(), facts.version.to_string()),
            ("n".to_owned(), facts.name),
            ("r".to_owned(), facts.revision.to_string()),
        ]);
        if let Some(port) = facts.lan_port {
            properties.insert("t".to_owned(), port.to_string());
        }
        if let Some(port) = facts.quic_port {
            properties.insert("q".to_owned(), port.to_string());
        }
        if !facts.codes.is_empty() {
            properties.insert("c".to_owned(), facts.codes.join(","));
        }
        let port = facts.lan_port.or(facts.quic_port).unwrap_or_default();
        let host = format!("starlink-{instance}.local.");
        let service = ServiceInfo::new(SERVICE_TYPE, &instance, &host, "", port, properties)
            .map_err(mdns)?
            .enable_addr_auto();
        let fullname = service.get_fullname().to_owned();
        daemon.register(service).map_err(mdns)?;
        *self
            .advertised
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(fullname);
        Ok(())
    }

    /// Withdraws the announcement.
    pub fn stop_advertising(&self) {
        self.registry.set_own(None);
        let name = self
            .advertised
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let (Some(daemon), Some(name)) = (&self.daemon, name)
            && let Err(error) = daemon.unregister(&name)
        {
            tracing::debug!(%error, "cannot withdraw mDNS record");
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DiscoveryEvent> {
        self.registry.subscribe()
    }

    pub fn peers(&self) -> Vec<NearbyPeer> {
        self.registry.peers()
    }

    /// Looks harder until the result is dropped.
    pub fn search(&self) -> Search<'_> {
        self.registry.search_started();
        Search(self)
    }

    /// The nearby device that shows `code` right now, and what the code does.
    pub fn find_by_code(&self, code: &PairingCode) -> Option<(NearbyPeer, CodeKind)> {
        self.peers().into_iter().find_map(|peer| {
            let kind = CodeKind::of(code, &peer.codes)?;
            Some((peer, kind))
        })
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        self.stop_advertising();
        if let Some(daemon) = &self.daemon {
            let _ = daemon.shutdown();
        }
    }
}

fn browse(registry: &Arc<Registry>) -> Result<ServiceDaemon, DiscoveryError> {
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
    let registry = registry.clone();
    tokio::spawn(async move {
        let mut ids: HashMap<String, DeviceId> = HashMap::new();
        while let Ok(event) = receiver.recv_async().await {
            match event {
                ServiceEvent::ServiceResolved(service) => {
                    if let Some((facts, ips)) = parse(&service) {
                        ids.insert(service.fullname.clone(), facts.device_id);
                        registry.resolved(facts, ips);
                    }
                }
                ServiceEvent::ServiceRemoved(_, fullname) => {
                    if let Some(id) = ids.remove(&fullname) {
                        registry.unresolved(id);
                    }
                }
                _ => {}
            }
        }
    });
    Ok(daemon)
}

fn parse(service: &ResolvedService) -> Option<(Announcement, Vec<IpAddr>)> {
    let text = |key: &str| service.txt_properties.get_property_val_str(key);
    let port = |key: &str| text(key).and_then(|value| value.parse::<u16>().ok());
    let ips = service
        .addresses
        .iter()
        .map(mdns_sd::ScopedIp::to_ip_addr)
        .filter(|ip| match ip {
            IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
            // Link-local IPv6 needs an interface scope that does not survive here.
            IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unicast_link_local(),
        })
        .collect();
    let facts = Announcement {
        version: port("v")?,
        device_id: text("id")?.parse().ok()?,
        name: text("n")?.to_owned(),
        lan_port: port("t"),
        quic_port: port("q"),
        codes: text("c")
            .map(|codes| codes.split(',').map(str::to_owned).collect())
            .unwrap_or_default(),
        revision: text("r").and_then(|value| value.parse().ok()).unwrap_or(0),
    };
    Some((facts, ips))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    type Test = Result<(), Box<dyn std::error::Error>>;

    /// Bob shows two codes, Alice finds them, Bob withdraws one and leaves.
    async fn find_each_other(options: DiscoveryOptions) -> Test {
        let (alice, bob) = (DeviceId([0xA1; 32]), DeviceId([0xB0; 32]));
        let (share, inbox) = (PairingCode::random()?, PairingCode::random()?);
        let browser = Discovery::start(alice, options)?;
        let mut events = browser.subscribe();
        let announcer = Discovery::start(bob, options)?;
        let mut advertisement = Advertisement {
            device_id: bob,
            device_name: "Bob's laptop".into(),
            lan_port: Some(4242),
            quic_port: Some(4343),
            codes: vec![
                (CodeKind::Share, share.clone()),
                (CodeKind::Inbox, inbox.clone()),
            ],
        };
        announcer.advertise(&advertisement)?;
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(10), events.recv())
                .await
                .map_err(|_| DiscoveryError::Mdns("no event".into()))?
                .map_err(|error| DiscoveryError::Mdns(error.to_string()))
        };
        let _search = browser.search();
        let found = loop {
            next().await?;
            if let Some(found) = browser.find_by_code(&share) {
                break found;
            }
        };
        let (peer, kind) = found;
        assert_eq!((peer.device_id, kind), (bob, CodeKind::Share));
        assert_eq!(peer.name, "Bob's laptop");
        assert!(!peer.lan_addrs.is_empty());
        assert!(peer.lan_addrs.iter().all(|addr| addr.port() == 4242));
        assert!(peer.quic_addrs.iter().all(|addr| addr.port() == 4343));
        let adapters = nic::adapters();
        assert!(peer.lan_addrs.iter().all(|addr| {
            adapters.iter().any(|adapter| {
                adapter.address == addr.ip()
                    && (adapter.is_usable() || options.loopback && addr.ip().is_loopback())
            })
        }));
        let other = browser.find_by_code(&inbox).map(|(_, kind)| kind);
        assert_eq!(other, Some(CodeKind::Inbox));

        advertisement.codes.remove(0);
        announcer.advertise(&advertisement)?;
        while browser.find_by_code(&share).is_some() {
            next().await?;
        }
        assert!(
            browser.find_by_code(&inbox).is_some(),
            "the other one stays"
        );
        drop(announcer);
        while next().await? != DiscoveryEvent::PeerLost(bob) {}
        Ok(())
    }

    #[tokio::test]
    async fn devices_find_each_other_over_mdns() -> Test {
        find_each_other(DiscoveryOptions {
            beacon_port: None,
            ..DiscoveryOptions::default()
        })
        .await
    }

    #[tokio::test]
    async fn devices_find_each_other_when_mdns_is_blocked() -> Test {
        find_each_other(DiscoveryOptions {
            mdns: false,
            beacon_port: Some(41_417),
            loopback: true,
        })
        .await
    }
}
