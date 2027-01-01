//! Finds a device by its 6-character code over the internet.
//!
//! The service stores an encrypted ticket under a tag. Both the tag and the key
//! come from the code through Argon2id, so the service can neither read a card
//! nor name its code. The ticket inside carries no session token: whoever finds
//! a device this way must still compare the 4-digit verification code.

use std::{sync::Arc, time::Duration};

use argon2::{Algorithm, Argon2, Params, Version};
use aws_lc_rs::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use data_encoding::HEXLOWER;
use reqwest::{Client, StatusCode};
use rustls::{ClientConfig, RootCertStore};
use starlink_protocol::identity::random_bytes;

use crate::{DiscoveryError, PairingCode, Ticket};

/// Where `relay/iroh-relay` serves it, next to the relay itself.
const PORT: u16 = 8443;
const TIMEOUT: Duration = Duration::from_secs(5);
const OWNER: &str = "x-starlink-owner";
/// Everyone must derive the same tag, so the salt cannot be random.
const SALT: &[u8] = b"starlink rendezvous v1";
const TAG_LEN: usize = 16;
const KEY_LEN: usize = 32;
/// Recommended by OWASP: 19 MiB, 2 passes, 1 lane.
const ARGON2_KIB: u32 = 19 * 1024;
const ARGON2_PASSES: u32 = 2;
/// No honest answer is longer.
const MAX_ANSWER: usize = 2048;

/// What a code stands for at the service.
struct Secret {
    tag: [u8; TAG_LEN],
    key: [u8; KEY_LEN],
}

impl Secret {
    async fn derive(code: &PairingCode) -> Result<Self, DiscoveryError> {
        let code = code.clone();
        tokio::task::spawn_blocking(move || {
            let mut bytes = [0; TAG_LEN + KEY_LEN];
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
            };
            secret.tag.copy_from_slice(&bytes[..TAG_LEN]);
            secret.key.copy_from_slice(&bytes[TAG_LEN..]);
            Ok(secret)
        })
        .await
        .map_err(failed)?
    }

    fn cipher(&self) -> Result<LessSafeKey, DiscoveryError> {
        let key = UnboundKey::new(&CHACHA20_POLY1305, &self.key).map_err(failed)?;
        Ok(LessSafeKey::new(key))
    }

    fn seal(&self, ticket: &Ticket) -> Result<Vec<u8>, DiscoveryError> {
        let ticket = Ticket {
            session_token: [0; 16],
            ..ticket.clone()
        };
        let nonce: [u8; NONCE_LEN] = random_bytes()?;
        let mut text = ticket.to_string().into_bytes();
        self.cipher()?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.tag),
                &mut text,
            )
            .map_err(failed)?;
        Ok([&nonce[..], &text].concat())
    }

    fn open(&self, sealed: &[u8]) -> Result<Ticket, DiscoveryError> {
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
        std::str::from_utf8(text).map_err(|_| damaged())?.parse()
    }
}

fn failed(error: impl std::fmt::Display) -> DiscoveryError {
    DiscoveryError::Rendezvous(error.to_string())
}

/// A code that this device has published.
pub struct Publication {
    secret: Secret,
    /// Proves to the service that the card is ours.
    owner: String,
}

/// Client of the service in `relay/rendezvous`.
#[derive(Debug, Clone)]
pub struct Rendezvous {
    http: Client,
    base: String,
}

impl Rendezvous {
    /// A card must be renewed before the service forgets it after 5 minutes.
    pub const RENEW_EVERY: Duration = Duration::from_secs(2 * 60);

    /// `base` is the address of the service, such as `https://relay.example:8443`.
    pub fn new(base: &str) -> Result<Self, DiscoveryError> {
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
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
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

    fn url(&self, secret: &Secret) -> String {
        format!("{}/v1/codes/{}", self.base, HEXLOWER.encode(&secret.tag))
    }

    /// Makes `code` lead to `ticket` from anywhere.
    pub async fn publish(
        &self,
        code: &PairingCode,
        ticket: &Ticket,
    ) -> Result<Publication, DiscoveryError> {
        let publication = Publication {
            secret: Secret::derive(code).await?,
            owner: HEXLOWER.encode(&random_bytes::<16>()?),
        };
        self.renew(&publication, ticket).await?;
        Ok(publication)
    }

    /// Keeps a code alive. The addresses in `ticket` may have changed.
    pub async fn renew(
        &self,
        publication: &Publication,
        ticket: &Ticket,
    ) -> Result<(), DiscoveryError> {
        let answer = self
            .http
            .put(self.url(&publication.secret))
            .header(OWNER, &publication.owner)
            .body(publication.secret.seal(ticket)?)
            .send()
            .await
            .map_err(failed)?;
        match answer.status() {
            StatusCode::CONFLICT => Err(DiscoveryError::CodeTaken),
            status if status.is_success() => Ok(()),
            status => Err(failed(status)),
        }
    }

    pub async fn withdraw(&self, publication: &Publication) -> Result<(), DiscoveryError> {
        self.http
            .delete(self.url(&publication.secret))
            .header(OWNER, &publication.owner)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(failed)?;
        Ok(())
    }

    /// Looks up a code. The session token of the ticket is meaningless.
    pub async fn find(&self, code: &PairingCode) -> Result<Option<Ticket>, DiscoveryError> {
        let secret = Secret::derive(code).await?;
        let mut answer = self
            .http
            .get(self.url(&secret))
            .send()
            .await
            .map_err(failed)?;
        match answer.status() {
            StatusCode::NOT_FOUND => return Ok(None),
            StatusCode::OK => {}
            status => return Err(failed(status)),
        }
        let mut sealed = Vec::new();
        while let Some(chunk) = answer.chunk().await.map_err(failed)? {
            sealed.extend_from_slice(&chunk);
            if sealed.len() > MAX_ANSWER {
                return Err(failed("the answer is too long"));
            }
        }
        secret.open(&sealed).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use starlink_protocol::DeviceId;

    use super::*;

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
        let sealed = secret.seal(&ticket())?;
        let found = secret.open(&sealed)?;
        assert_eq!(found.endpoint_id, ticket().endpoint_id);
        assert_eq!(found.session_token, [0; 16], "the token stays here");
        assert!(sealed.len() < MAX_ANSWER);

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
        let service = Rendezvous::new(&base)?;
        let code = PairingCode::random()?;

        assert!(service.find(&code).await?.is_none());
        let publication = service.publish(&code, &ticket()).await?;
        let found = service.find(&code).await?;
        assert_eq!(found.map(|t| t.lan_addrs), Some(ticket().lan_addrs));

        let taken = service.publish(&code, &ticket()).await;
        assert!(matches!(taken, Err(DiscoveryError::CodeTaken)));
        service.renew(&publication, &ticket()).await?;
        service.withdraw(&publication).await?;
        assert!(service.find(&code).await?.is_none());
        Ok(())
    }
}
