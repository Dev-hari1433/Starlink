use std::{fmt, str::FromStr};

use serde::{Deserialize, Serialize};
use starlink_protocol::identity::random_bytes;

use crate::DiscoveryError;

/// Same alphabet as the Starlink web app: no look-alike characters.
const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH: usize = 6;

/// What a device does for whoever enters its code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CodeKind {
    /// It sends files.
    Share,
    /// It receives files.
    Inbox,
}

impl CodeKind {
    const ALL: [Self; 2] = [Self::Share, Self::Inbox];

    /// Value announced on the local network, so the code itself never is.
    pub fn announce(self, code: &PairingCode) -> String {
        let prefix = match self {
            Self::Share => 's',
            Self::Inbox => 'i',
        };
        format!("{prefix}{}", code.tag())
    }

    /// The kind under which `announced` contains `code`.
    pub fn of(code: &PairingCode, announced: &[String]) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|kind| announced.contains(&kind.announce(code)))
    }
}

/// Six characters that let devices find each other.
///
/// A code only *locates* a device; it is far too short to be a secret. Whoever
/// uses one must still compare the 4-digit verification code.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PairingCode(String);

impl PairingCode {
    pub fn random() -> Result<Self, DiscoveryError> {
        let raw: [u8; LENGTH] = random_bytes()?;
        // 256 is a multiple of 32, so the mapping is unbiased.
        Ok(Self(
            raw.iter()
                .map(|byte| char::from(ALPHABET[usize::from(byte % 32)]))
                .collect(),
        ))
    }

    fn tag(&self) -> String {
        let digest = blake3::derive_key("starlink pairing code tag v1", self.0.as_bytes());
        data_encoding::HEXLOWER.encode(&digest[..8])
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PairingCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for PairingCode {
    type Err = DiscoveryError;

    /// Case-insensitive; spaces and dashes are ignored.
    fn from_str(text: &str) -> Result<Self, DiscoveryError> {
        let code: String = text
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(|c| c.to_ascii_uppercase())
            .collect();
        if code.len() == LENGTH && code.bytes().all(|byte| ALPHABET.contains(&byte)) {
            Ok(Self(code))
        } else {
            Err(DiscoveryError::InvalidCode)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_parse_leniently() -> Result<(), DiscoveryError> {
        let code = PairingCode::random()?;
        let typed = format!(
            " {}-{} ",
            code.as_str()[..3].to_lowercase(),
            &code.as_str()[3..]
        );
        assert_eq!(typed.parse::<PairingCode>()?, code);
        assert!(!code.tag().contains(code.as_str()));
        for bad in ["", "ABC", "ABCDE0", "ABCDEFG", "ÀBCDE"] {
            assert!(bad.parse::<PairingCode>().is_err(), "{bad}");
        }
        Ok(())
    }
}
