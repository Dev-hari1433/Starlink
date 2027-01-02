//! Finding devices: mDNS-SD and UDP packets on the local network, tickets and the rendezvous
//! service everywhere else.

mod beacon;
mod board;
pub mod code;
pub mod error;
pub mod mdns;
mod names;
pub mod nic;
mod registry;
pub mod rendezvous;
pub mod ticket;
mod wifi;

pub use beacon::BEACON_PORT;
pub use board::PUBLIC_BOARDS;
pub use code::{CodeKind, PairingCode};
pub use error::DiscoveryError;
pub use mdns::{
    Advertisement, Discovery, DiscoveryEvent, DiscoveryOptions, NearbyPeer, SERVICE_TYPE, Search,
};
pub use rendezvous::{Listing, Publication, Rendezvous};
pub use ticket::Ticket;
pub use wifi::{SteadyWifi, WifiLink, steady_wifi, wifi_link};
