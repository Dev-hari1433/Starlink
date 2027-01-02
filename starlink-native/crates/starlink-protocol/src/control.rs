use std::{fmt, net::SocketAddr, str::FromStr};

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
    /// The dialing device wants to send. The token says how it found us.
    Push {
        transfer_id: TransferId,
        token: Option<AccessToken>,
    },
    /// The dialing device wants to receive what the ticket or code refers to.
    Pull { token: AccessToken },
    /// Answers [`ControlFrame::DialMe`]: this connection is the one you asked for.
    Reverse { nonce: [u8; 16] },
    /// Adds QUIC lanes to a transfer, on the network it already uses.
    Assist { transfer_id: TransferId },
    /// Adds another network to a running transfer.
    Bond {
        transfer_id: TransferId,
        network: BondNetwork,
    },
}

/// What kind of network a [`Intent::Bond`] adds, where only one side can tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BondNetwork {
    /// Another adapter on both devices.
    Lan,
    /// A cable that forwards a port to the phone.
    Cable,
    MobileData,
    /// A second way into the internet of a computer.
    SecondInternet,
}

/// What the dialing device was given: the secret of a ticket, or a code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AccessToken {
    Ticket([u8; 16]),
    Code(String),
}

/// Largest number of addresses in one [`ControlFrame::DialMe`].
pub const MAX_DIAL_ADDRS: usize = 8;
/// Most QUIC addresses in one message.
pub const MAX_QUIC_ADDRS: usize = 16;

/// Live measurements of one device, about one transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Gauges {
    /// Speed of the disk while it was busy, in Mbit/s. Zero when unknown.
    pub disk_mbps: u32,
    /// Share of the time the disk was busy, in percent.
    pub disk_busy_pct: u8,
    /// Share of the time network lanes waited for a free slab, in percent.
    pub pool_wait_pct: u8,
    /// Time spent in `fsync` during the last second, in milliseconds.
    pub fsync_ms: u32,
    pub is_phone: bool,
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
        /// Largest block the sender can hold, in bytes.
        max_block_size: u32,
    },
    TransferAccept {
        transfer_id: TransferId,
        /// What both sides use from here on; never above `max_block_size`.
        block_size: u32,
    },
    TransferReject {
        transfer_id: TransferId,
        reason: String,
    },
    BitSetSync {
        received: BlockBitSet,
    },
    /// `change` counts up, because two connections may swap the order.
    SetPaused {
        paused: bool,
        change: u32,
    },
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
    /// Our connection attempts to you were blocked; please try ours. Sent
    /// before `Open`.
    DialMe {
        #[serde(deserialize_with = "bounded::vec::<_, _, MAX_DIAL_ADDRS>")]
        addrs: Vec<SocketAddr>,
        nonce: [u8; 16],
    },
    /// None of the addresses in `DialMe` could be reached either.
    DialFailed,
    /// The sender would like extra lanes, but only the other side knows an
    /// address to dial.
    WantAssist,
    /// Where the sending device can be reached. Sent when a transfer starts and
    /// whenever it changes.
    Networks(Networks),
    /// What one side measured, so that both can explain the speed.
    Gauges(Gauges),
}

/// Every way to a device.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Networks {
    /// LAN addresses, one list for each adapter.
    #[serde(deserialize_with = "bounded::vec::<_, _, MAX_DIAL_ADDRS>")]
    pub lan: Vec<Vec<SocketAddr>>,
    /// Addresses for QUIC, which may also work across the internet.
    #[serde(deserialize_with = "bounded::vec::<_, _, MAX_QUIC_ADDRS>")]
    pub quic: Vec<SocketAddr>,
    pub relay_url: Option<String>,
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
            ControlFrame::SetPaused {
                paused: true,
                change: 1,
            },
            ControlFrame::BlockAck {
                indices: vec![1, 2, 300],
            },
            ControlFrame::BitSetSync { received },
            ControlFrame::TransferOffer {
                transfer_id: id,
                manifest: Manifest::default(),
                max_block_size: 1024 * 1024,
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
