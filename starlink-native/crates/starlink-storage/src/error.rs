use std::{io, path::PathBuf};

use starlink_protocol::ProtocolError;
use thiserror::Error;

/// Storage-layer failures.
#[derive(Debug, Error)]
pub enum StorageError {
    #[error("{action} {path}: {source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("not enough free space: {needed} bytes needed, {available} available")]
    InsufficientSpace { needed: u64, available: u64 },
    #[error("unsafe path in transfer: {0:?}")]
    UnsafePath(String),
    #[error("{0} changed while it was being sent")]
    SourceChanged(PathBuf),
    #[error("nothing to send")]
    NothingToSend,
    #[error("block {0} failed integrity verification")]
    CorruptBlock(u32),
    #[error("checkpoint database: {0}")]
    Database(String),
    #[error("the memory pool is closed")]
    PoolClosed,
    #[error("an I/O worker stopped unexpectedly")]
    WorkerFailed,
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
}

impl StorageError {
    pub(crate) fn io(
        action: &'static str,
        path: impl Into<PathBuf>,
    ) -> impl FnOnce(io::Error) -> Self {
        let path = path.into();
        move |source| Self::Io {
            action,
            path,
            source,
        }
    }
}
