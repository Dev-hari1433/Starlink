use serde::{Deserialize, Serialize};

use crate::{Digest, ProtocolError, bounded};

/// Upper bound on files (and on empty folders) in one transfer; keeps a hostile
/// offer from exhausting memory.
pub const MAX_MANIFEST_FILES: usize = 100_000;
/// Upper bound on one relative path, in bytes.
pub const MAX_PATH_LEN: usize = 4096;

/// One regular file. `path` is relative and always uses `/` separators.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    #[serde(deserialize_with = "bounded::string::<_, MAX_PATH_LEN>")]
    pub path: String,
    pub size: u64,
    /// Modification time in milliseconds since the Unix epoch.
    pub modified_ms: i64,
}

/// What the sender picked, so the receiving app can present it accordingly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ContentKind {
    #[default]
    Files,
    /// Text, links or images straight from the clipboard.
    Clipboard,
}

/// Everything the receiver needs to know before any payload byte is sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Manifest {
    pub content: ContentKind,
    #[serde(deserialize_with = "bounded::vec::<_, _, MAX_MANIFEST_FILES>")]
    pub files: Vec<FileEntry>,
    /// Directories that contain no files and would otherwise be lost.
    #[serde(deserialize_with = "bounded::strings::<_, MAX_MANIFEST_FILES, MAX_PATH_LEN>")]
    pub empty_dirs: Vec<String>,
}

impl Manifest {
    pub fn total_bytes(&self) -> u64 {
        self.files
            .iter()
            .fold(0u64, |sum, file| sum.saturating_add(file.size))
    }

    /// Stable fingerprint of names, sizes and modification times.
    pub fn fingerprint(&self) -> Result<Digest, ProtocolError> {
        let bytes =
            postcard::to_stdvec(self).map_err(|error| ProtocolError::Codec(error.to_string()))?;
        Ok(blake3::derive_key("starlink manifest v1", &bytes))
    }

    /// Structural limits. Path *safety* is enforced by the storage layer.
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.files.len() + self.empty_dirs.len() > MAX_MANIFEST_FILES {
            return Err(ProtocolError::InvalidManifest("too many entries".into()));
        }
        let paths = self.files.iter().map(|file| &file.path);
        for path in paths.chain(self.empty_dirs.iter()) {
            if path.is_empty() || path.len() > MAX_PATH_LEN {
                return Err(ProtocolError::InvalidManifest(
                    "path is empty or too long".into(),
                ));
            }
        }
        let mut total = 0u64;
        for file in &self.files {
            total = total
                .checked_add(file.size)
                .ok_or(ProtocolError::TransferTooLarge)?;
        }
        Ok(())
    }
}
