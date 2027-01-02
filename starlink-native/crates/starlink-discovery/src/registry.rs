//! What this device announces, and what it heard from others over mDNS and
//! over the UDP beacon.

use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::{
        Mutex, MutexGuard, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use starlink_protocol::DeviceId;
use tokio::sync::{Notify, broadcast};

use crate::mdns::{DiscoveryEvent, NearbyPeer};

/// TXT values are limited to 255 bytes including the key.
pub(crate) const MAX_NAME_BYTES: usize = 100;
/// Codes that one device announces at the same time.
pub(crate) const MAX_CODES: usize = 8;
const EVENT_BACKLOG: usize = 64;
/// A device that the beacon has not heard for this long is gone.
const SILENCE: Duration = Duration::from_secs(16);

/// Facts about one device, as announced by itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Announcement {
    pub version: u16,
    pub device_id: DeviceId,
    pub name: String,
    pub lan_port: Option<u16>,
    pub quic_port: Option<u16>,
    /// See [`crate::CodeKind`].
    pub codes: Vec<String>,
    /// Grows with every change, to tell old news from new.
    pub revision: u64,
}

impl Announcement {
    /// Whether the numbers and texts are within what an honest device sends.
    fn is_sane(&self) -> bool {
        self.name.len() <= MAX_NAME_BYTES
            && self.codes.len() <= MAX_CODES
            && self.codes.iter().all(|code| code.len() <= 32)
    }
}

#[derive(Default)]
struct Entry {
    mdns: Option<(Announcement, Vec<IpAddr>)>,
    beacon: Option<(Announcement, HashMap<IpAddr, Instant>)>,
}

impl Entry {
    /// Everything known about the device, newest facts first.
    fn merged(&self) -> Option<NearbyPeer> {
        let (mdns, beacon) = (self.mdns.as_ref(), self.beacon.as_ref());
        let facts = match (mdns, beacon) {
            (Some((a, _)), Some((b, _))) => Some(if a.revision > b.revision { a } else { b }),
            (Some((a, _)), None) => Some(a),
            (None, Some((b, _))) => Some(b),
            (None, None) => None,
        }?;
        let mut ips: Vec<IpAddr> = mdns.map(|(_, ips)| ips.clone()).unwrap_or_default();
        if let Some((_, heard)) = beacon {
            ips.extend(heard.keys());
        }
        ips.sort();
        ips.dedup();
        let sockets = |port: Option<u16>| -> Vec<SocketAddr> {
            port.map(|port| ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect())
                .unwrap_or_default()
        };
        Some(NearbyPeer {
            device_id: facts.device_id,
            name: facts.name.chars().filter(|c| !c.is_control()).collect(),
            lan_addrs: sockets(facts.lan_port),
            quic_addrs: sockets(facts.quic_port),
            protocol_version: facts.version,
            codes: facts.codes.clone(),
        })
    }
}

pub(crate) struct Registry {
    own_id: DeviceId,
    own: Mutex<Option<Announcement>>,
    peers: Mutex<HashMap<DeviceId, Entry>>,
    events: broadcast::Sender<DiscoveryEvent>,
    searches: AtomicUsize,
    changed: Notify,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Registry {
    pub fn new(own_id: DeviceId) -> Self {
        Self {
            own_id,
            own: Mutex::default(),
            peers: Mutex::default(),
            events: broadcast::Sender::new(EVENT_BACKLOG),
            searches: AtomicUsize::new(0),
            changed: Notify::new(),
        }
    }

    pub fn own_id(&self) -> DeviceId {
        self.own_id
    }

    pub fn own(&self) -> Option<Announcement> {
        lock(&self.own).clone()
    }

    pub fn set_own(&self, own: Option<Announcement>) {
        *lock(&self.own) = own;
        self.changed.notify_one();
    }

    pub fn is_showing_codes(&self) -> bool {
        lock(&self.own)
            .as_ref()
            .is_some_and(|own| !own.codes.is_empty())
    }

    /// Resolves when the beacon has a reason to speak right away.
    pub async fn changed(&self) {
        self.changed.notified().await;
    }

    pub fn is_searching(&self) -> bool {
        self.searches.load(Ordering::Relaxed) > 0
    }

    pub fn search_started(&self) {
        self.searches.fetch_add(1, Ordering::Relaxed);
        self.changed.notify_one();
    }

    pub fn search_ended(&self) {
        self.searches.fetch_sub(1, Ordering::Relaxed);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DiscoveryEvent> {
        self.events.subscribe()
    }

    pub fn peers(&self) -> Vec<NearbyPeer> {
        lock(&self.peers)
            .values()
            .filter_map(Entry::merged)
            .collect()
    }

    /// Addresses that answer the beacon, so nobody needs to look there again.
    pub fn heard_addresses(&self) -> HashSet<IpAddr> {
        let peers = lock(&self.peers);
        peers
            .values()
            .filter_map(|entry| entry.beacon.as_ref())
            .flat_map(|(_, heard)| heard.keys().copied())
            .collect()
    }

    /// Changes what is known about one device and reports the difference.
    fn update(&self, id: DeviceId, change: impl FnOnce(&mut Entry)) {
        if id == self.own_id {
            return;
        }
        let mut peers = lock(&self.peers);
        let entry = peers.entry(id).or_default();
        let before = entry.merged();
        change(entry);
        let after = entry.merged();
        if after.is_none() {
            peers.remove(&id);
        }
        let event = match (before, after) {
            (None, Some(peer)) => DiscoveryEvent::PeerDiscovered(peer),
            (Some(before), Some(peer)) if before != peer => DiscoveryEvent::PeerUpdated(peer),
            (Some(_), None) => DiscoveryEvent::PeerLost(id),
            _ => return,
        };
        // Nobody listening is fine; the map stays current.
        let _ = self.events.send(event);
    }

    pub fn resolved(&self, facts: Announcement, ips: Vec<IpAddr>) {
        if facts.is_sane() {
            self.update(facts.device_id, |entry| entry.mdns = Some((facts, ips)));
        }
    }

    pub fn unresolved(&self, id: DeviceId) {
        self.update(id, |entry| entry.mdns = None);
    }

    pub fn heard(&self, facts: Announcement, from: IpAddr, now: Instant) {
        if !facts.is_sane() {
            return;
        }
        self.update(facts.device_id, |entry| {
            let (known, sources) = entry
                .beacon
                .get_or_insert_with(|| (facts.clone(), HashMap::new()));
            if facts.revision >= known.revision {
                *known = facts;
            }
            sources.insert(from, now);
        });
    }

    /// A goodbye. Anyone can send one, so it only counts for its own address.
    pub fn gone(&self, id: DeviceId, from: IpAddr) {
        self.update(id, |entry| {
            if let Some((_, sources)) = &mut entry.beacon {
                sources.remove(&from);
                if sources.is_empty() {
                    entry.beacon = None;
                }
            }
        });
    }

    pub fn expire(&self, now: Instant) {
        let ids: Vec<DeviceId> = lock(&self.peers).keys().copied().collect();
        for id in ids {
            self.update(id, |entry| {
                if let Some((_, sources)) = &mut entry.beacon {
                    sources.retain(|_, seen| now.duration_since(*seen) < SILENCE);
                    if sources.is_empty() {
                        entry.beacon = None;
                    }
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(revision: u64, codes: &[&str]) -> Announcement {
        Announcement {
            version: 3,
            device_id: DeviceId([7; 32]),
            name: "Phone".into(),
            lan_port: Some(4000),
            quic_port: None,
            codes: codes.iter().map(|code| (*code).to_owned()).collect(),
            revision,
        }
    }

    #[test]
    fn newest_facts_win_and_addresses_add_up() {
        let registry = Registry::new(DeviceId([1; 32]));
        let (wifi, cable) = ([192, 168, 1, 5].into(), [192, 168, 42, 129].into());
        let now = Instant::now();
        registry.resolved(facts(1, &[]), vec![wifi]);
        registry.heard(facts(2, &["sabc"]), cable, now);
        // An old packet that arrives late changes nothing.
        registry.heard(facts(1, &[]), wifi, now);
        let peers = registry.peers();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].codes, ["sabc"]);
        assert_eq!(peers[0].lan_addrs.len(), 2);

        registry.unresolved(DeviceId([7; 32]));
        registry.gone(DeviceId([7; 32]), cable);
        assert_eq!(registry.peers()[0].lan_addrs, [SocketAddr::new(wifi, 4000)]);
        registry.expire(now + SILENCE);
        assert!(registry.peers().is_empty());
    }

    #[test]
    fn own_and_oversized_announcements_are_ignored() {
        let registry = Registry::new(DeviceId([7; 32]));
        let here = [10, 0, 0, 1].into();
        registry.heard(facts(1, &[]), here, Instant::now());
        assert!(registry.peers().is_empty());
        let registry = Registry::new(DeviceId([1; 32]));
        registry.heard(facts(1, &["s"; MAX_CODES + 1]), here, Instant::now());
        assert!(registry.peers().is_empty());
    }
}
