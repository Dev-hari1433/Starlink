use std::{
    collections::{HashMap, hash_map::Entry},
    net::IpAddr,
    time::{Duration, Instant},
};

use axum::body::Bytes;

/// How long a card stays without being renewed.
pub const TTL: Duration = Duration::from_secs(10 * 60);
/// Far more than an encrypted ticket needs.
pub const MAX_CARD: usize = 2048;
/// Keeps the whole service below about 100 MB.
const MAX_CARDS: usize = 20_000;
const MAX_CLIENTS: usize = 100_000;
/// Requests that one address may send at once, and per minute.
const BURST: f64 = 30.0;
const PER_MINUTE: f64 = 30.0;

/// Names a card: derived from the code, which never reaches this service.
pub type Tag = [u8; 16];
/// Secret of the device that published a card.
pub type Owner = [u8; 16];

/// An encrypted ticket that this service cannot read.
struct Card {
    owner: Owner,
    sealed: Bytes,
    expires: Instant,
}

/// A token bucket.
struct Client {
    tokens: f64,
    updated: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Another device uses this tag.
    Taken,
    Full,
}

/// Everything the service knows. Lives in memory only.
#[derive(Default)]
pub struct Store {
    cards: HashMap<Tag, Card>,
    clients: HashMap<IpAddr, Client>,
}

impl Store {
    /// Adds or renews a card.
    pub fn publish(
        &mut self,
        tag: Tag,
        owner: Owner,
        sealed: Bytes,
        now: Instant,
    ) -> Result<(), Refusal> {
        let full = self.cards.len() >= MAX_CARDS;
        let card = Card {
            owner,
            sealed,
            expires: now + TTL,
        };
        match self.cards.entry(tag) {
            Entry::Occupied(mut slot) => {
                if slot.get().owner != owner && slot.get().expires > now {
                    return Err(Refusal::Taken);
                }
                slot.insert(card);
            }
            Entry::Vacant(_) if full => return Err(Refusal::Full),
            Entry::Vacant(slot) => {
                slot.insert(card);
            }
        }
        Ok(())
    }

    pub fn find(&self, tag: &Tag, now: Instant) -> Option<Bytes> {
        self.cards
            .get(tag)
            .filter(|card| card.expires > now)
            .map(|card| card.sealed.clone())
    }

    pub fn withdraw(&mut self, tag: &Tag, owner: &Owner) {
        if self.cards.get(tag).is_some_and(|card| card.owner == *owner) {
            self.cards.remove(tag);
        }
    }

    /// Counts one request. Guessing codes must stay hopeless.
    pub fn admit(&mut self, client: IpAddr, now: Instant) -> bool {
        let client = network_of(client);
        if self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(&client) {
            return false;
        }
        let entry = self.clients.entry(client).or_insert(Client {
            tokens: BURST,
            updated: now,
        });
        let refill = now.duration_since(entry.updated).as_secs_f64() * PER_MINUTE / 60.0;
        entry.tokens = (entry.tokens + refill).min(BURST);
        entry.updated = now;
        let allowed = entry.tokens >= 1.0;
        if allowed {
            entry.tokens -= 1.0;
        }
        allowed
    }

    /// Forgets expired cards, and clients that have been quiet.
    pub fn sweep(&mut self, now: Instant) {
        self.cards.retain(|_, card| card.expires > now);
        let quiet = Duration::from_secs_f64(BURST / PER_MINUTE * 60.0);
        self.clients
            .retain(|_, client| now.duration_since(client.updated) < quiet);
    }
}

/// One customer usually owns a whole /64 of IPv6 addresses.
fn network_of(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(v6) => IpAddr::from((u128::from(v6) >> 64 << 64).to_be_bytes()),
        v4 => v4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CARD: Bytes = Bytes::from_static(b"sealed");

    #[test]
    fn cards_expire_and_belong_to_their_owner() {
        let mut store = Store::default();
        let start = Instant::now();
        assert_eq!(store.publish([1; 16], [7; 16], CARD, start), Ok(()));
        assert_eq!(store.find(&[1; 16], start), Some(CARD));
        assert_eq!(store.find(&[2; 16], start), None);

        assert_eq!(
            store.publish([1; 16], [8; 16], CARD, start),
            Err(Refusal::Taken)
        );
        store.withdraw(&[1; 16], &[8; 16]);
        assert_eq!(store.cards.len(), 1);

        let later = start + TTL / 2;
        assert_eq!(store.publish([1; 16], [7; 16], CARD, later), Ok(()));
        assert!(store.find(&[1; 16], start + TTL).is_some(), "was renewed");
        assert!(store.find(&[1; 16], later + TTL).is_none());
        store.sweep(later + TTL);
        assert!(store.cards.is_empty());

        assert_eq!(store.publish([1; 16], [7; 16], CARD, start), Ok(()));
        store.withdraw(&[1; 16], &[7; 16]);
        assert!(store.cards.is_empty());
    }

    #[test]
    fn one_network_cannot_guess_quickly() -> Result<(), std::net::AddrParseError> {
        let mut store = Store::default();
        let start = Instant::now();
        let guesses = (0..200u32)
            .filter(|guess| {
                let address = IpAddr::from([0x2001, 0xdb8, 0, 1, 0, 0, 0, *guess as u16]);
                store.admit(address, start)
            })
            .count();
        assert_eq!(guesses, 30);
        assert!(store.admit("192.0.2.1".parse()?, start), "others may");
        let neighbour = "2001:db8:0:1::ffff".parse()?;
        assert!(!store.admit(neighbour, start + Duration::from_secs(1)));
        assert!(store.admit(neighbour, start + Duration::from_secs(5)));
        store.sweep(start + Duration::from_secs(120));
        assert!(store.clients.is_empty());
        Ok(())
    }

    #[test]
    fn memory_is_bounded() {
        let mut store = Store::default();
        let now = Instant::now();
        for index in 0..MAX_CARDS as u128 {
            assert_eq!(
                store.publish(index.to_be_bytes(), [0; 16], CARD, now),
                Ok(())
            );
        }
        assert_eq!(
            store.publish([255; 16], [0; 16], CARD, now),
            Err(Refusal::Full)
        );
        assert_eq!(store.publish([0; 16], [0; 16], CARD, now), Ok(()));
    }
}
