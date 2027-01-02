//! Files that other Android apps hand out. They have an address instead of a
//! path, and only the app can ask the system for them. Reading them in place
//! saves a copy in the app's own storage, however large the file is.

use std::{fs::File, path::Path, sync::OnceLock};

use crate::StorageError;

const SCHEME: &str = "content://";

/// One entry behind an address: a file, or what a folder holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub address: String,
    /// Relative, with `/` between folders. Starts with the chosen name.
    pub path: String,
    pub size: u64,
    pub modified_ms: i64,
    /// Listed only when there is nothing inside.
    pub is_empty_dir: bool,
}

/// How the system is asked. Both block.
#[derive(Debug, Clone, Copy)]
pub struct DocumentAccess {
    /// Everything behind an address, with the contents of folders.
    pub list: fn(&str) -> Option<Vec<Document>>,
    /// Opens a file for reading at any position.
    pub open: fn(&str) -> Option<File>,
}

static ACCESS: OnceLock<DocumentAccess> = OnceLock::new();

/// Call it once, before the first transfer.
pub fn set_document_access(access: DocumentAccess) {
    let _ = ACCESS.set(access);
}

/// The address, if `path` is one.
pub(crate) fn address(path: &Path) -> Option<&str> {
    path.to_str().filter(|text| text.starts_with(SCHEME))
}

fn refused(address: &str) -> StorageError {
    let error = std::io::Error::from(std::io::ErrorKind::NotFound);
    StorageError::io("cannot open", address)(error)
}

pub(crate) fn list(address: &str) -> Result<Vec<Document>, StorageError> {
    ACCESS
        .get()
        .and_then(|access| (access.list)(address))
        .ok_or_else(|| refused(address))
}

pub(crate) fn open(address: &str) -> Result<File, StorageError> {
    ACCESS
        .get()
        .and_then(|access| (access.open)(address))
        .ok_or_else(|| refused(address))
}

#[cfg(test)]
mod tests {
    use std::{fs, path::PathBuf};

    use starlink_protocol::{MIN_BLOCK_SIZE, TransferPlan};

    use super::*;
    use crate::{PayloadSource, SourceSet};

    /// Stands in for Android: the address holds the path of a real folder.
    fn real(address: &str) -> PathBuf {
        address.trim_start_matches(SCHEME).into()
    }

    #[test]
    fn documents_are_read_in_place() -> Result<(), Box<dyn std::error::Error>> {
        set_document_access(DocumentAccess {
            list: |address| {
                let size = fs::metadata(real(address).join("film.mp4")).ok()?.len();
                Some(vec![
                    Document {
                        address: format!("{address}/film.mp4"),
                        path: "trip/film.mp4".into(),
                        size,
                        modified_ms: 5,
                        is_empty_dir: false,
                    },
                    Document {
                        address: String::new(),
                        path: "trip/empty".into(),
                        size: 0,
                        modified_ms: 0,
                        is_empty_dir: true,
                    },
                ])
            },
            open: |address| File::open(real(address)).ok(),
        });
        let dir = tempfile::tempdir()?;
        let film = dir.path().join("film.mp4");
        fs::write(&film, vec![7; 300_000])?;
        let address = format!("{SCHEME}{}", dir.path().display());
        let source = SourceSet::scan(&[PayloadSource::Path(address.into())])?;
        assert_eq!(source.manifest().files[0].path, "trip/film.mp4");
        assert_eq!(source.manifest().empty_dirs, ["trip/empty"]);
        let plan = TransferPlan::new(source.manifest(), MIN_BLOCK_SIZE as u32)?;
        let mut block = vec![0; plan.block(0)?.payload_len as usize];
        source.read_block(&plan, 0, &mut block)?;
        assert!(block.ends_with(&[7; 300_000]), "the real content");
        source.verify_unchanged()?;
        fs::write(&film, b"short")?;
        assert!(source.verify_unchanged().is_err());
        let gone = PayloadSource::Path(format!("{SCHEME}/nowhere").into());
        assert!(SourceSet::scan(&[gone]).is_err());
        Ok(())
    }
}
