//! Finding devices: mDNS-SD on the local network, tickets and the rendezvous
//! service everywhere else.

pub mod code;
pub mod error;
pub mod mdns;
pub mod nic;
pub mod rendezvous;
pub mod ticket;
mod wifi;

pub use code::PairingCode;
pub use error::DiscoveryError;
pub use mdns::{Advertisement, Discovery, DiscoveryEvent, NearbyPeer, SERVICE_TYPE};
pub use rendezvous::{Publication, Rendezvous};
pub use ticket::Ticket;
pub use wifi::{WifiLink, wifi_link};
