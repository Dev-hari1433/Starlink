use std::{fmt, str::FromStr};

use aws_lc_rs::{
    rand::SystemRandom,
    signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey},
};
use serde::{Deserialize, Serialize};

use crate::{ControlFrame, Digest, PROTOCOL_VERSION, ProtocolError};

const SIGNATURE_CONTEXT: &[u8] = b"starlink auth v1\0";
/// Longest device name accepted from a peer, in bytes.
pub const MAX_DEVICE_NAME_LEN: usize = 128;

pub(crate) fn fill_random(out: &mut [u8]) -> Result<(), ProtocolError> {
    aws_lc_rs::rand::SecureRandom::fill(&SystemRandom::new(), out)
        .map_err(|_| ProtocolError::Crypto("system randomness unavailable"))
}

/// Returns `N` bytes from the operating system's secure generator.
pub fn random_bytes<const N: usize>() -> Result<[u8; N], ProtocolError> {
    let mut out = [0; N];
    fill_random(&mut out)?;
    Ok(out)
}

/// Public Ed25519 key of a device. Identical to its `iroh` endpoint id.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct DeviceId(pub [u8; 32]);

impl DeviceId {
    /// First ten hex digits, for logs and lists.
    pub fn short(&self) -> String {
        self.to_string().chars().take(10).collect()
    }
}

impl fmt::Display for DeviceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&data_encoding::HEXLOWER.encode(&self.0))
    }
}

impl fmt::Debug for DeviceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "DeviceId({})", self.short())
    }
}

impl FromStr for DeviceId {
    type Err = ProtocolError;

    fn from_str(text: &str) -> Result<Self, ProtocolError> {
        data_encoding::HEXLOWER_PERMISSIVE
            .decode(text.as_bytes())
            .ok()
            .and_then(|raw| raw.try_into().ok())
            .map(Self)
            .ok_or_else(|| ProtocolError::Codec("invalid device id".into()))
    }
}

/// Long-lived Ed25519 key pair of this device.
pub struct DeviceIdentity {
    seed: [u8; 32],
    keys: Ed25519KeyPair,
    id: DeviceId,
}

impl fmt::Debug for DeviceIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "DeviceIdentity({:?})", self.id)
    }
}

impl DeviceIdentity {
    pub fn generate() -> Result<Self, ProtocolError> {
        Self::from_seed(random_bytes()?)
    }

    pub fn from_seed(seed: [u8; 32]) -> Result<Self, ProtocolError> {
        let keys = Ed25519KeyPair::from_seed_unchecked(&seed)
            .map_err(|_| ProtocolError::Crypto("invalid Ed25519 seed"))?;
        let id = keys
            .public_key()
            .as_ref()
            .try_into()
            .map(DeviceId)
            .map_err(|_| ProtocolError::Crypto("unexpected public key length"))?;
        Ok(Self { seed, keys, id })
    }

    /// The secret seed. Handle with care: whoever holds it is this device.
    pub fn seed(&self) -> &[u8; 32] {
        &self.seed
    }

    pub fn id(&self) -> DeviceId {
        self.id
    }
}

/// Which side opened the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandshakeRole {
    Dialer,
    Listener,
}

/// Outcome of a successful mutual authentication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerAuth {
    pub device_id: DeviceId,
    pub device_name: String,
    /// Channel-bound hash both sides agree on.
    pub transcript: Digest,
}

/// Symmetric commit/reveal/sign handshake.
///
/// 1. both send `Hello` with a commitment to a fresh nonce;
/// 2. both reveal the nonce in `AuthChallenge`;
/// 3. both sign the transcript, which includes the TLS exporter value of this
///    very connection, in `AuthVerify`.
///
/// The commitment prevents a man in the middle from searching for nonces that
/// make the two 4-digit codes collide: it gets one guess in 10,000.
pub struct Handshake<'a> {
    identity: &'a DeviceIdentity,
    role: HandshakeRole,
    channel_binding: Digest,
    nonce: [u8; 32],
    hello: ControlFrame,
}

impl<'a> Handshake<'a> {
    pub fn new(
        identity: &'a DeviceIdentity,
        role: HandshakeRole,
        channel_binding: Digest,
        device_name: &str,
    ) -> Result<Self, ProtocolError> {
        let nonce = random_bytes()?;
        let mut name = device_name.to_owned();
        while name.len() > MAX_DEVICE_NAME_LEN {
            name.pop();
        }
        let hello = ControlFrame::Hello {
            version: PROTOCOL_VERSION,
            device_id: identity.id,
            device_name: name,
            commitment: commit(&nonce),
        };
        Ok(Self {
            identity,
            role,
            channel_binding,
            nonce,
            hello,
        })
    }

    pub fn hello(&self) -> &ControlFrame {
        &self.hello
    }

    /// Reveal the nonce. Must only be sent after the peer's `Hello` arrived.
    pub fn challenge(&self) -> ControlFrame {
        ControlFrame::AuthChallenge { nonce: self.nonce }
    }

    /// Checks the peer's `Hello` and revealed nonce, and signs the transcript.
    pub fn verify_challenge(
        self,
        peer_hello: &ControlFrame,
        peer_challenge: &ControlFrame,
        expected_peer: Option<DeviceId>,
    ) -> Result<(ControlFrame, PendingAuth), ProtocolError> {
        let ControlFrame::Hello {
            version,
            device_id,
            device_name,
            commitment,
        } = peer_hello
        else {
            return Err(ProtocolError::AuthFailed("expected Hello"));
        };
        if *version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedVersion(*version));
        }
        if device_name.len() > MAX_DEVICE_NAME_LEN {
            return Err(ProtocolError::AuthFailed("device name too long"));
        }
        if expected_peer.is_some_and(|expected| expected != *device_id) {
            return Err(ProtocolError::AuthFailed("unexpected device identity"));
        }
        if *device_id == self.identity.id {
            return Err(ProtocolError::AuthFailed("connected to itself"));
        }
        let ControlFrame::AuthChallenge { nonce } = peer_challenge else {
            return Err(ProtocolError::AuthFailed("expected AuthChallenge"));
        };
        if commit(nonce) != *commitment {
            return Err(ProtocolError::AuthFailed("nonce does not match commitment"));
        }
        let (own, peer) = (
            (self.hello.encode()?, self.nonce),
            (peer_hello.encode()?, *nonce),
        );
        let (dialer, listener) = match self.role {
            HandshakeRole::Dialer => (&own, &peer),
            HandshakeRole::Listener => (&peer, &own),
        };
        let mut hasher = blake3::Hasher::new_derive_key("starlink transcript v1");
        hasher.update(&self.channel_binding);
        // Hello frames carry their own length prefix, so concatenation is unambiguous.
        hasher.update(&dialer.0).update(&listener.0);
        hasher.update(&dialer.1).update(&listener.1);
        let transcript = *hasher.finalize().as_bytes();
        let signature = self
            .identity
            .keys
            .sign(&signed_message(self.role, &transcript));
        Ok((
            ControlFrame::AuthVerify {
                signature: signature.as_ref().to_vec(),
            },
            PendingAuth {
                peer: PeerAuth {
                    device_id: *device_id,
                    device_name: device_name.chars().filter(|c| !c.is_control()).collect(),
                    transcript,
                },
                peer_role: match self.role {
                    HandshakeRole::Dialer => HandshakeRole::Listener,
                    HandshakeRole::Listener => HandshakeRole::Dialer,
                },
            },
        ))
    }
}

/// Waiting for the peer's signature.
#[derive(Debug)]
pub struct PendingAuth {
    peer: PeerAuth,
    peer_role: HandshakeRole,
}

impl PendingAuth {
    pub fn finish(self, peer_verify: &ControlFrame) -> Result<PeerAuth, ProtocolError> {
        let ControlFrame::AuthVerify { signature } = peer_verify else {
            return Err(ProtocolError::AuthFailed("expected AuthVerify"));
        };
        UnparsedPublicKey::new(&ED25519, &self.peer.device_id.0)
            .verify(
                &signed_message(self.peer_role, &self.peer.transcript),
                signature,
            )
            .map_err(|_| ProtocolError::AuthFailed("bad signature"))?;
        Ok(self.peer)
    }
}

fn commit(nonce: &[u8; 32]) -> Digest {
    blake3::derive_key("starlink nonce commitment v1", nonce)
}

fn signed_message(role: HandshakeRole, transcript: &Digest) -> Vec<u8> {
    let role = match role {
        HandshakeRole::Dialer => b'D',
        HandshakeRole::Listener => b'L',
    };
    [SIGNATURE_CONTEXT, &[role], transcript].concat()
}

/// Deterministic 4-digit code people compare on both screens.
pub fn derive_sas(transcript: &Digest, sender: &DeviceId, receiver: &DeviceId) -> String {
    let mut hasher = blake3::Hasher::new_derive_key("starlink sas v1");
    hasher
        .update(transcript)
        .update(&sender.0)
        .update(&receiver.0);
    let mut raw = [0u8; 8];
    hasher.finalize_xof().fill(&mut raw);
    format!("{:04}", u64::from_le_bytes(raw) % 10_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(
        binding_a: Digest,
        binding_b: Digest,
        expect: Option<DeviceId>,
    ) -> Result<(PeerAuth, PeerAuth), ProtocolError> {
        let (a, b) = (DeviceIdentity::generate()?, DeviceIdentity::generate()?);
        let ha = Handshake::new(&a, HandshakeRole::Dialer, binding_a, "a")?;
        let hb = Handshake::new(&b, HandshakeRole::Listener, binding_b, "b")?;
        let (hello_a, hello_b) = (ha.hello().clone(), hb.hello().clone());
        let (chal_a, chal_b) = (ha.challenge(), hb.challenge());
        let (sig_a, pend_a) = ha.verify_challenge(&hello_b, &chal_b, expect)?;
        let (sig_b, pend_b) = hb.verify_challenge(&hello_a, &chal_a, None)?;
        Ok((pend_a.finish(&sig_b)?, pend_b.finish(&sig_a)?))
    }

    #[test]
    fn both_sides_agree() -> Result<(), ProtocolError> {
        let (seen_by_a, seen_by_b) = run([7; 32], [7; 32], None)?;
        assert_eq!(seen_by_a.transcript, seen_by_b.transcript);
        let (a, b) = (seen_by_b.device_id, seen_by_a.device_id);
        let sas = derive_sas(&seen_by_a.transcript, &a, &b);
        assert_eq!(sas.len(), 4);
        assert_eq!(sas, derive_sas(&seen_by_b.transcript, &a, &b));
        Ok(())
    }

    #[test]
    fn relayed_channel_is_detected() {
        assert_eq!(
            run([1; 32], [2; 32], None),
            Err(ProtocolError::AuthFailed("bad signature"))
        );
    }

    #[test]
    fn wrong_peer_is_detected() {
        assert_eq!(
            run([1; 32], [1; 32], Some(DeviceId([9; 32]))),
            Err(ProtocolError::AuthFailed("unexpected device identity"))
        );
    }

    #[test]
    fn changed_nonce_breaks_the_commitment() -> Result<(), ProtocolError> {
        let (a, b) = (DeviceIdentity::generate()?, DeviceIdentity::generate()?);
        let ha = Handshake::new(&a, HandshakeRole::Dialer, [0; 32], "a")?;
        let hb = Handshake::new(&b, HandshakeRole::Listener, [0; 32], "b")?;
        let forged = ControlFrame::AuthChallenge { nonce: [3; 32] };
        assert!(ha.verify_challenge(hb.hello(), &forged, None).is_err());
        Ok(())
    }
}
