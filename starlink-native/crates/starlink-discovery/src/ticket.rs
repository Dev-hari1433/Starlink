use std::{fmt, net::SocketAddr, str::FromStr};

use data_encoding::BASE64URL_NOPAD;
use serde::{Deserialize, Serialize};
use starlink_protocol::{DeviceId, identity::random_bytes};

use crate::DiscoveryError;

const PREFIX: &str = "starlink1:";
const MAX_ENCODED: usize = 4096;

/// Everything needed to reach and authenticate one device: a bearer secret, to
/// be shared only with the intended person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    pub endpoint_id: DeviceId,
    pub lan_addrs: Vec<SocketAddr>,
    pub quic_addrs: Vec<SocketAddr>,
    pub relay_url: Option<String>,
    pub session_token: [u8; 16],
}

impl Ticket {
    pub fn new_token() -> Result<[u8; 16], DiscoveryError> {
        Ok(random_bytes()?)
    }
}

impl fmt::Display for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let bytes = postcard::to_stdvec(self).map_err(|_| fmt::Error)?;
        write!(f, "{PREFIX}{}", BASE64URL_NOPAD.encode(&bytes))
    }
}

impl FromStr for Ticket {
    type Err = DiscoveryError;

    fn from_str(text: &str) -> Result<Self, DiscoveryError> {
        let body = text
            .trim()
            .strip_prefix(PREFIX)
            .ok_or(DiscoveryError::InvalidTicket("missing starlink1: prefix"))?;
        if body.len() > MAX_ENCODED {
            return Err(DiscoveryError::InvalidTicket("too long"));
        }
        let bytes = BASE64URL_NOPAD
            .decode(body.as_bytes())
            .map_err(|_| DiscoveryError::InvalidTicket("damaged text"))?;
        match postcard::take_from_bytes(&bytes) {
            Ok((ticket, [])) => Ok(ticket),
            _ => Err(DiscoveryError::InvalidTicket("damaged content")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_round_trip() -> Result<(), DiscoveryError> {
        let ticket = Ticket {
            endpoint_id: DeviceId([5; 32]),
            lan_addrs: vec![SocketAddr::from(([192, 168, 1, 4], 4040))],
            quic_addrs: vec![],
            relay_url: Some("https://relay.example/".into()),
            session_token: Ticket::new_token()?,
        };
        let text = ticket.to_string();
        assert!(text.len() < 160, "{} chars", text.len());
        assert_eq!(format!(" {text}\n").parse::<Ticket>()?, ticket);
        assert!(text[..text.len() - 4].parse::<Ticket>().is_err());
        assert!("starlink2:AAAA".parse::<Ticket>().is_err());
        Ok(())
    }
}
