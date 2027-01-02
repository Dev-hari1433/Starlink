//! Finds a device by its 6-character code over the internet.
//!
//! A service stores an encrypted ticket under a tag. Both the tag and the key
//! come from the code through Argon2id, so the service can neither read a card
//! nor name its code. The ticket inside carries no session token: whoever finds
//! a device this way must still compare the 4-digit verification code.

use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use argon2::{Algorithm, Argon2, Params, Version};
use aws_lc_rs::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use data_encoding::HEXLOWER;
use reqwest::{Client, Response, StatusCode};
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use starlink_protocol::identity::random_bytes;

use crate::{CodeKind, DiscoveryError, PairingCode, Ticket, board::Board};

/// Where `relay/iroh-relay` serves it, next to the relay itself.
const PORT: u16 = 8443;
const TIMEOUT: Duration = Duration::from_secs(5);
const OWNER: &str = "x-starlink-owner";
/// Everyone must derive the same tag, so the salt cannot be random.
const SALT: &[u8] = b"starlink rendezvous v2";
const TAG_LEN: usize = 16;
const KEY_LEN: usize = 32;
/// Recommended by OWASP: 19 MiB, 2 passes, 1 lane.
const ARGON2_KIB: u32 = 19 * 1024;
const ARGON2_PASSES: u32 = 2;
/// Fits into one packet of the public board after encoding.
pub(crate) const MAX_SEALED: usize = 600;
pub(crate) const CARD_LIFETIME: Duration = Duration::from_secs(5 * 60);
/// No honest answer is longer.
const MAX_ANSWER: usize = 2048;

/// What a code stands for. Nothing in here ever leaves the device.
pub(crate) struct Secret {
    tag: [u8; TAG_LEN],
    key: [u8; KEY_LEN],
    /// Signs entries on the public board; its public half is their address.
    pub signing_seed: [u8; KEY_LEN],
}

/// What a code leads to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listing {
    pub kind: CodeKind,
    pub device_name: String,
    /// How to reach the device. Its session token is never published.
    pub ticket: Ticket,
}

/// What travels to another device through a service, encrypted.
#[derive(Serialize, Deserialize)]
struct Card {
    /// Unix time in seconds, by the clock of the service.
    expires: u64,
    listing: Listing,
}

impl Secret {
    async fn derive(code: &PairingCode) -> Result<Self, DiscoveryError> {
        let code = code.clone();
        tokio::task::spawn_blocking(move || {
            let mut bytes = [0; TAG_LEN + 2 * KEY_LEN];
            Params::new(ARGON2_KIB, ARGON2_PASSES, 1, Some(bytes.len()))
                .and_then(|params| {
                    Argon2::new(Algorithm::Argon2id, Version::V0x13, params).hash_password_into(
                        code.as_str().as_bytes(),
                        SALT,
                        &mut bytes,
                    )
                })
                .map_err(failed)?;
            let mut secret = Self {
                tag: [0; TAG_LEN],
                key: [0; KEY_LEN],
                signing_seed: [0; KEY_LEN],
            };
            let (tag, keys) = bytes.split_at(TAG_LEN);
            let (key, seed) = keys.split_at(KEY_LEN);
            secret.tag.copy_from_slice(tag);
            secret.key.copy_from_slice(key);
            secret.signing_seed.copy_from_slice(seed);
            Ok(secret)
        })
        .await
        .map_err(failed)?
    }

    fn cipher(&self) -> Result<LessSafeKey, DiscoveryError> {
        let key = UnboundKey::new(&CHACHA20_POLY1305, &self.key).map_err(failed)?;
        Ok(LessSafeKey::new(key))
    }

    /// At most [`MAX_SEALED`] bytes; surplus addresses are left out.
    pub fn seal(&self, listing: &Listing, expires: u64) -> Result<Vec<u8>, DiscoveryError> {
        let mut card = Card {
            expires,
            listing: listing.clone(),
        };
        card.listing.ticket.session_token = [0; 16];
        let mut text = loop {
            let text = postcard::to_stdvec(&card).map_err(failed)?;
            if text.len() + NONCE_LEN + CHACHA20_POLY1305.tag_len() <= MAX_SEALED {
                break text;
            }
            let addrs = &mut card.listing.ticket;
            if addrs.quic_addrs.pop().is_none() && addrs.lan_addrs.pop().is_none() {
                return Err(failed("the ticket is too long"));
            }
        };
        let nonce: [u8; NONCE_LEN] = random_bytes()?;
        self.cipher()?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.tag),
                &mut text,
            )
            .map_err(failed)?;
        Ok([&nonce[..], &text].concat())
    }

    /// The listing, and when it expires.
    pub fn open(&self, sealed: &[u8]) -> Result<(Listing, u64), DiscoveryError> {
        let damaged = || DiscoveryError::InvalidTicket("damaged content");
        let (nonce, text) = sealed.split_first_chunk().ok_or_else(damaged)?;
        let mut text = text.to_vec();
        let text = self
            .cipher()?
            .open_in_place(
                Nonce::assume_unique_for_key(*nonce),
                Aad::from(self.tag),
                &mut text,
            )
            .map_err(|_| damaged())?;
        match postcard::take_from_bytes::<Card>(text) {
            Ok((card, [])) => Ok((card.listing, card.expires)),
            _ => Err(damaged()),
        }
    }
}

pub(crate) fn failed(error: impl std::fmt::Display) -> DiscoveryError {
    DiscoveryError::Rendezvous(error.to_string())
}

pub(crate) fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// A code that this device has published.
pub struct Publication {
    secret: Secret,
    /// Proves to our own service that the card is ours.
    owner: String,
}

/// Finds devices by code over the internet: through the service in
/// `relay/rendezvous`, through the public board, or both.
#[derive(Debug, Clone)]
pub struct Rendezvous {
    http: Client,
    /// Address of our own service.
    own: Option<String>,
    board: Option<Board>,
}

impl Rendezvous {
    /// A card must be renewed before it expires after 5 minutes.
    pub const RENEW_EVERY: Duration = Duration::from_secs(2 * 60);

    /// `own` is the address of our own service, such as
    /// `https://relay.example:8443`, and `board` that of a public one, such as
    /// [`PUBLIC_BOARD`](crate::PUBLIC_BOARD).
    pub fn new(own: Option<&str>, board: Option<&str>) -> Result<Self, DiscoveryError> {
        let roots: RootCertStore = webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect();
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let tls = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(failed)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let http = Client::builder()
            .tls_backend_preconfigured(tls)
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(failed)?;
        let trimmed = |base: &str| base.trim_end_matches('/').to_owned();
        Ok(Self {
            own: own.map(trimmed),
            board: board.map(|base| Board::new(http.clone(), trimmed(base))),
            http,
        })
    }

    /// Address of the service that belongs to a relay of our own kit.
    pub fn beside_relay(relay_url: &str) -> Option<String> {
        let url = reqwest::Url::parse(relay_url).ok()?;
        if url.scheme() != "https" {
            return None;
        }
        // Relay URLs are often written with a dot after the host name.
        let host = url.host_str()?.trim_end_matches('.');
        Some(format!("https://{host}:{PORT}"))
    }

    /// Makes `code` lead to `listing` from anywhere. One working service is
    /// enough.
    pub async fn publish(
        &self,
        code: &PairingCode,
        listing: &Listing,
    ) -> Result<Publication, DiscoveryError> {
        let publication = Publication {
            secret: Secret::derive(code).await?,
            owner: HEXLOWER.encode(&random_bytes::<16>()?),
        };
        let own = async {
            match &self.own {
                Some(base) => Some(self.put_own(base, &publication, listing).await),
                None => None,
            }
        };
        let board = async {
            match &self.board {
                Some(board) => Some(board.claim(&publication.secret, listing).await),
                None => None,
            }
        };
        let (own, board) = tokio::join!(own, board);
        let taken = |result: &Option<Result<(), DiscoveryError>>| {
            matches!(result, Some(Err(DiscoveryError::CodeTaken)))
        };
        if taken(&own) || taken(&board) {
            if matches!(own, Some(Ok(()))) {
                let _ = self.withdraw_own(&publication).await;
            }
            return Err(DiscoveryError::CodeTaken);
        }
        any_works([own, board])?;
        Ok(publication)
    }

    /// Keeps a code alive. The addresses in `listing` may have changed.
    pub async fn renew(
        &self,
        publication: &Publication,
        listing: &Listing,
    ) -> Result<(), DiscoveryError> {
        let own = async {
            match &self.own {
                Some(base) => Some(self.put_own(base, publication, listing).await),
                None => None,
            }
        };
        let board = async {
            match &self.board {
                Some(board) => Some(board.put(&publication.secret, listing).await),
                None => None,
            }
        };
        let (own, board) = tokio::join!(own, board);
        any_works([own, board])
    }

    pub async fn withdraw(&self, publication: &Publication) -> Result<(), DiscoveryError> {
        let board = async {
            match &self.board {
                Some(board) => board.clear(&publication.secret).await,
                None => Ok(()),
            }
        };
        let (own, board) = tokio::join!(self.withdraw_own(publication), board);
        own.and(board)
    }

    /// Looks up a code, and takes the first answer.
    pub async fn find(&self, code: &PairingCode) -> Result<Option<Listing>, DiscoveryError> {
        let secret = Secret::derive(code).await?;
        let own = async {
            match &self.own {
                Some(base) => self.get_own(base, &secret).await,
                None => Ok(None),
            }
        };
        let board = async {
            match &self.board {
                Some(board) => board.get(&secret).await,
                None => Ok(None),
            }
        };
        tokio::pin!(own, board);
        let (first, second) = tokio::select! {
            first = &mut own => match first {
                Ok(Some(listing)) => return Ok(Some(listing)),
                first => (first, board.await),
            },
            first = &mut board => match first {
                Ok(Some(listing)) => return Ok(Some(listing)),
                first => (first, own.await),
            },
        };
        match (first, second) {
            (_, Ok(Some(listing))) => Ok(Some(listing)),
            // Silence of one service says nothing about the code.
            (Err(error), _) | (_, Err(error)) => Err(error),
            _ => Ok(None),
        }
    }

    fn own_url(base: &str, secret: &Secret) -> String {
        format!("{base}/v1/codes/{}", HEXLOWER.encode(&secret.tag))
    }

    async fn put_own(
        &self,
        base: &str,
        publication: &Publication,
        listing: &Listing,
    ) -> Result<(), DiscoveryError> {
        let sealed = publication
            .secret
            .seal(listing, unix_now() + CARD_LIFETIME.as_secs())?;
        let answer = self
            .http
            .put(Self::own_url(base, &publication.secret))
            .header(OWNER, &publication.owner)
            .body(sealed)
            .send()
            .await
            .map_err(failed)?;
        match answer.status() {
            StatusCode::CONFLICT => Err(DiscoveryError::CodeTaken),
            status if status.is_success() => Ok(()),
            status => Err(failed(status)),
        }
    }

    async fn withdraw_own(&self, publication: &Publication) -> Result<(), DiscoveryError> {
        let Some(base) = &self.own else {
            return Ok(());
        };
        self.http
            .delete(Self::own_url(base, &publication.secret))
            .header(OWNER, &publication.owner)
            .send()
            .await
            .and_then(Response::error_for_status)
            .map_err(failed)?;
        Ok(())
    }

    /// Our own service forgets expired cards itself.
    async fn get_own(
        &self,
        base: &str,
        secret: &Secret,
    ) -> Result<Option<Listing>, DiscoveryError> {
        let url = Self::own_url(base, secret);
        let answer = self.http.get(url).send().await.map_err(failed)?;
        match answer.status() {
            StatusCode::NOT_FOUND => return Ok(None),
            StatusCode::OK => {}
            status => return Err(failed(status)),
        }
        let sealed = read_short(answer).await?;
        secret.open(&sealed).map(|(listing, _)| Some(listing))
    }
}

/// Reads an answer, which is never long when the service is honest.
pub(crate) async fn read_short(mut answer: Response) -> Result<Vec<u8>, DiscoveryError> {
    let mut body = Vec::new();
    while let Some(chunk) = answer.chunk().await.map_err(failed)? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_ANSWER {
            return Err(failed("the answer is too long"));
        }
    }
    Ok(body)
}

/// Fails only if every service that was asked failed.
fn any_works(results: [Option<Result<(), DiscoveryError>>; 2]) -> Result<(), DiscoveryError> {
    let mut last = failed("no code service is set up");
    for result in results.into_iter().flatten() {
        match result {
            Ok(()) => return Ok(()),
            Err(error) => last = error,
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use starlink_protocol::DeviceId;

    use super::*;

    fn listing() -> Listing {
        Listing {
            kind: CodeKind::Inbox,
            device_name: "Phone".into(),
            ticket: ticket(),
        }
    }

    fn ticket() -> Ticket {
        Ticket {
            endpoint_id: DeviceId([5; 32]),
            lan_addrs: vec![([192, 168, 1, 4], 4040).into()],
            quic_addrs: vec![],
            relay_url: Some("https://relay.example/".into()),
            session_token: [9; 16],
        }
    }

    #[test]
    fn service_lives_beside_the_relay() {
        let base = Rendezvous::beside_relay("https://relay.example.com./");
        assert_eq!(base.as_deref(), Some("https://relay.example.com:8443"));
        assert_eq!(Rendezvous::beside_relay("http://10.0.0.1:3340"), None);
        assert_eq!(Rendezvous::beside_relay("nonsense"), None);
    }

    #[tokio::test]
    async fn service_learns_neither_code_nor_ticket() -> Result<(), DiscoveryError> {
        let code = PairingCode::random()?;
        let secret = Secret::derive(&code).await?;
        let sealed = secret.seal(&listing(), 77)?;
        let (found, expires) = secret.open(&sealed)?;
        assert_eq!(expires, 77);
        assert_eq!(found.ticket.endpoint_id, ticket().endpoint_id);
        assert_eq!(found.ticket.session_token, [0; 16], "the token stays here");
        let mut crowded = listing();
        crowded.ticket.quic_addrs = vec![([0xfd00, 1, 2, 3, 4, 5, 6, 7], 5050).into(); 60];
        let trimmed = secret.seal(&crowded, 77)?;
        assert!(trimmed.len() <= MAX_SEALED);
        let (trimmed, _) = secret.open(&trimmed)?;
        assert_eq!(trimmed.ticket.lan_addrs, ticket().lan_addrs);
        assert!(trimmed.ticket.quic_addrs.len() > 10);

        let other = Secret::derive(&PairingCode::random()?).await?;
        assert!(other.open(&sealed).is_err());
        let mut damaged = sealed;
        if let Some(byte) = damaged.last_mut() {
            *byte ^= 1;
        }
        assert!(secret.open(&damaged).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn codes_travel_through_the_real_service() -> Result<(), Box<dyn std::error::Error>> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", listener.local_addr()?);
        tokio::spawn(starlink_rendezvous::serve(listener, false));
        let service = Rendezvous::new(Some(&base), None)?;
        let code = PairingCode::random()?;

        assert!(service.find(&code).await?.is_none());
        let publication = service.publish(&code, &listing()).await?;
        let found = service.find(&code).await?;
        assert_eq!(
            found.map(|found| found.ticket.lan_addrs),
            Some(ticket().lan_addrs)
        );

        let taken = service.publish(&code, &listing()).await;
        assert!(matches!(taken, Err(DiscoveryError::CodeTaken)));
        service.renew(&publication, &listing()).await?;
        service.withdraw(&publication).await?;
        assert!(service.find(&code).await?.is_none());
        Ok(())
    }
}
