//! Finding devices: mDNS-SD on the local network, tickets everywhere else.

pub mod code;
pub mod error;
pub mod mdns;
pub mod nic;
pub mod ticket;

pub use code::PairingCode;
pub use error::DiscoveryError;
pub use mdns::{Advertisement, Discovery, DiscoveryEvent, NearbyPeer, SERVICE_TYPE};
pub use ticket::Ticket;
