use std::{fmt, str::FromStr};

use serde::{Deserialize, Serialize};

use crate::{
    BlockBitSet, DeviceId, Digest, Manifest, ProtocolError, bounded, identity::MAX_DEVICE_NAME_LEN,
};

/// Largest control frame accepted before the peer is authenticated.
pub const MAX_PREAUTH_FRAME: usize = 4 * 1024;
/// Largest control frame accepted afterwards (bounded by very large manifests).
pub const MAX_CONTROL_FRAME: usize = 64 * 1024 * 1024;

/// Random 128-bit transfer identifier; stable across reconnects.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TransferId(pub [u8; 16]);

impl TransferId {
    pub fn random() -> Result<Self, ProtocolError> {
        let mut raw = [0; 16];
        crate::identity::fill_random(&mut raw)?;
        Ok(Self(raw))
    }
}

impl fmt::Display for TransferId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&data_encoding::HEXLOWER.encode(&self.0))
    }
}

impl fmt::Debug for TransferId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "TransferId({self})")
    }
}

impl FromStr for TransferId {
    type Err = ProtocolError;

    fn from_str(text: &str) -> Result<Self, ProtocolError> {
        data_encoding::HEXLOWER_PERMISSIVE
            .decode(text.as_bytes())
            .ok()
            .and_then(|raw| raw.try_into().ok())
            .map(Self)
            .ok_or_else(|| ProtocolError::Codec("invalid transfer id".into()))
    }
}

/// Why a peer opened a session. Sent only after both devices are authenticated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Intent {
    /// The dialing device wants to send. The token proves it holds our ticket.
    Push {
        transfer_id: TransferId,
        token: Option<[u8; 16]>,
    },
    /// The dialing device wants to receive what the ticket or code refers to.
    Pull { token: PullToken },
}

/// How a pulling device names the share it wants.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PullToken {
    Ticket([u8; 16]),
    Code(String),
}

/// `postcard`-encoded messages on the control stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ControlFrame {
    Hello {
        version: u16,
        device_id: DeviceId,
        #[serde(deserialize_with = "bounded::string::<_, MAX_DEVICE_NAME_LEN>")]
        device_name: String,
        /// BLAKE3 commitment to the nonce revealed in `AuthChallenge`.
        commitment: Digest,
    },
    AuthChallenge {
        nonce: [u8; 32],
    },
    AuthVerify {
        /// Ed25519 signature over the channel-bound transcript.
        signature: Vec<u8>,
    },
    Open(Intent),
    TransferOffer {
        transfer_id: TransferId,
        manifest: Manifest,
    },
    TransferAccept {
        transfer_id: TransferId,
    },
    TransferReject {
        transfer_id: TransferId,
        reason: String,
    },
    BitSetSync {
        received: BlockBitSet,
    },
    Pause,
    Resume,
    Cancel,
    BlockAck {
        indices: Vec<u32>,
    },
    BlockResendRequest {
        block_index: u32,
    },
    Complete {
        root: Digest,
    },
    Error {
        message: String,
    },
    Ping {
        seq: u64,
    },
    Pong {
        seq: u64,
    },
}

impl ControlFrame {
    /// Encodes as `[len u32 LE][postcard bytes]`.
    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        let mut out = postcard::to_extend(self, vec![0u8; 4])
            .map_err(|error| ProtocolError::Codec(error.to_string()))?;
        let size = out.len() - 4;
        if size > MAX_CONTROL_FRAME {
            return Err(ProtocolError::FrameTooLarge {
                size,
                limit: MAX_CONTROL_FRAME,
            });
        }
        out[..4].copy_from_slice(&(size as u32).to_le_bytes());
        Ok(out)
    }

    /// Decodes the postcard body (without the length prefix).
    pub fn decode(body: &[u8]) -> Result<Self, ProtocolError> {
        match postcard::take_from_bytes(body) {
            Ok((frame, [])) => Ok(frame),
            Ok(_) => Err(ProtocolError::Codec("trailing bytes".into())),
            Err(error) => Err(ProtocolError::Codec(error.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_round_trip() -> Result<(), ProtocolError> {
        let id = TransferId::random()?;
        let mut received = BlockBitSet::new(9);
        received.insert(3);
        for frame in [
            ControlFrame::Pause,
            ControlFrame::BlockAck {
                indices: vec![1, 2, 300],
            },
            ControlFrame::BitSetSync { received },
            ControlFrame::TransferOffer {
                transfer_id: id,
                manifest: Manifest::default(),
            },
        ] {
            let bytes = frame.encode()?;
            assert_eq!(
                u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize,
                bytes.len() - 4
            );
            assert_eq!(ControlFrame::decode(&bytes[4..])?, frame);
        }
        assert_eq!(id.to_string().parse::<TransferId>()?, id);
        Ok(())
    }

    #[test]
    fn garbage_is_an_error_not_a_panic() {
        for seed in 0u32..2000 {
            let raw = crate::hash_block(&seed.to_le_bytes());
            let _ = ControlFrame::decode(&raw[..(seed % 33) as usize]);
        }
        assert!(ControlFrame::decode(&[]).is_err());
    }
}
