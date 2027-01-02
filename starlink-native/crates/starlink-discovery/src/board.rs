//! Codes over the internet without a server of our own.
//!
//! The iroh project, whose public relays this app uses by default, also runs a
//! public board for small signed records (pkarr). A code leads to a key pair
//! through Argon2id; the board sees an entry of that unrelated-looking key, with
//! encrypted content, and the IP address of whoever asks.

use iroh_base::SecretKey;
use iroh_dns::pkarr::SignedPacket;
use reqwest::{Client, Response, StatusCode, header::DATE};

use crate::{
    DiscoveryError,
    rendezvous::{CARD_LIFETIME, Listing, Secret, failed, read_short, unix_now},
};

/// The public board of the iroh project.
pub const PUBLIC_BOARD: &str = "https://dns.iroh.link/pkarr";
const RECORD: &str = "_starlink";
/// Seconds. Only matters to DNS, which nobody uses here.
const TTL: u32 = 30;
/// One text in a DNS packet holds 255 bytes; the first one is the position.
const PART_BYTES: usize = 250;

#[derive(Debug, Clone)]
pub(crate) struct Board {
    http: Client,
    base: String,
}

fn packet(secret: &Secret, content: &[u8]) -> Result<SignedPacket, DiscoveryError> {
    let text = data_encoding::BASE64URL_NOPAD.encode(content);
    let parts = text
        .as_bytes()
        .chunks(PART_BYTES)
        .enumerate()
        .map(|(index, part)| format!("{index}{}", String::from_utf8_lossy(part)));
    let key = SecretKey::from_bytes(&secret.signing_seed);
    SignedPacket::from_txt_strings(&key, RECORD, parts, TTL).map_err(failed)
}

/// What [`packet`] put in. Empty for a withdrawn entry.
fn content(packet: &SignedPacket) -> Option<Vec<u8>> {
    let mut parts = packet.txt_records(RECORD);
    parts.sort();
    let text: String = parts.iter().filter_map(|part| part.get(1..)).collect();
    data_encoding::BASE64URL_NOPAD.decode(text.as_bytes()).ok()
}

/// The clock of the board decides about expiry, because people's clocks are
/// often wrong.
fn time_of(answer: &Response) -> u64 {
    answer
        .headers()
        .get(DATE)
        .and_then(|date| date.to_str().ok())
        .and_then(|date| httpdate::parse_http_date(date).ok())
        .and_then(|date| date.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or_else(unix_now, |since| since.as_secs())
}

impl Board {
    pub fn new(http: Client, base: String) -> Self {
        Self { http, base }
    }

    fn url(&self, secret: &Secret) -> String {
        let key = SecretKey::from_bytes(&secret.signing_seed).public();
        format!("{}/{}", self.base, key.to_z32())
    }

    async fn read(&self, secret: &Secret) -> Result<(Option<Listing>, u64), DiscoveryError> {
        let answer = self
            .http
            .get(self.url(secret))
            .send()
            .await
            .map_err(failed)?;
        let now = time_of(&answer);
        match answer.status() {
            StatusCode::NOT_FOUND => return Ok((None, now)),
            StatusCode::OK => {}
            status => return Err(failed(status)),
        }
        let key = SecretKey::from_bytes(&secret.signing_seed).public();
        let payload = read_short(answer).await?;
        let packet = SignedPacket::from_relay_payload(&key, &payload).map_err(failed)?;
        let listing = content(&packet)
            .filter(|sealed| !sealed.is_empty())
            .and_then(|sealed| secret.open(&sealed).ok())
            .filter(|(_, expires)| *expires > now)
            .map(|(listing, _)| listing);
        Ok((listing, now))
    }

    async fn write(&self, secret: &Secret, content: &[u8]) -> Result<(), DiscoveryError> {
        let answer = self
            .http
            .put(self.url(secret))
            .body(packet(secret, content)?.to_relay_payload())
            .send()
            .await
            .map_err(failed)?;
        if answer.status().is_success() {
            Ok(())
        } else {
            Err(failed(answer.status()))
        }
    }

    pub async fn get(&self, secret: &Secret) -> Result<Option<Listing>, DiscoveryError> {
        Ok(self.read(secret).await?.0)
    }

    /// First entry under a code, unless somebody else uses it right now.
    pub async fn claim(&self, secret: &Secret, listing: &Listing) -> Result<(), DiscoveryError> {
        let (existing, now) = self.read(secret).await?;
        if existing.is_some() {
            return Err(DiscoveryError::CodeTaken);
        }
        let sealed = secret.seal(listing, now + CARD_LIFETIME.as_secs())?;
        self.write(secret, &sealed).await
    }

    pub async fn put(&self, secret: &Secret, listing: &Listing) -> Result<(), DiscoveryError> {
        let (_, now) = self.read(secret).await?;
        let sealed = secret.seal(listing, now + CARD_LIFETIME.as_secs())?;
        self.write(secret, &sealed).await
    }

    pub async fn clear(&self, secret: &Secret) -> Result<(), DiscoveryError> {
        self.write(secret, &[]).await
    }
}

#[cfg(test)]
mod tests {
    use crate::{CodeKind, Listing, PUBLIC_BOARD, PairingCode, Rendezvous, Ticket};
    use starlink_protocol::DeviceId;

    /// Talks to the real public board. Run it with `--ignored` on a machine
    /// with internet access.
    #[tokio::test]
    #[ignore = "needs the internet"]
    async fn codes_travel_over_the_public_board() -> Result<(), Box<dyn std::error::Error>> {
        let board = Rendezvous::new(None, Some(PUBLIC_BOARD))?;
        let code = PairingCode::random()?;
        let ticket = Ticket {
            endpoint_id: DeviceId([5; 32]),
            lan_addrs: vec![([192, 168, 1, 4], 4040).into(); 8],
            quic_addrs: vec![([0xfd00, 1, 2, 3, 4, 5, 6, 7], 5050).into(); 30],
            relay_url: Some("https://relay.example/".into()),
            session_token: [9; 16],
        };
        let mut listing = Listing {
            kind: CodeKind::Share,
            device_name: "Laptop".into(),
            ticket,
        };
        assert!(board.find(&code).await?.is_none());
        let publication = board.publish(&code, &listing).await?;
        let found = board.find(&code).await?.ok_or("not found")?;
        assert_eq!(found.ticket.lan_addrs, listing.ticket.lan_addrs);
        assert_eq!(found.ticket.session_token, [0; 16]);
        assert!(board.publish(&code, &listing).await.is_err(), "taken");
        listing.ticket.relay_url = None;
        board.renew(&publication, &listing).await?;
        let renewed = board.find(&code).await?.ok_or("not found")?;
        assert_eq!(renewed.ticket.relay_url, None);
        board.withdraw(&publication).await?;
        assert!(board.find(&code).await?.is_none());
        Ok(())
    }
}
