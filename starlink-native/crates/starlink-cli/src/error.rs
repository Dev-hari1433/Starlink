use starlink_core::{CoreError, TransferState};
use thiserror::Error;

/// Anything that makes the command line tool exit with an error.
#[derive(Debug, Error)]
pub enum CliError {
    #[error(transparent)]
    Core(#[from] CoreError),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("transfer did not complete: {0}")]
    Unfinished(String),
    #[error("timed out in state {0:?}")]
    Timeout(TransferState),
    #[error("{0}")]
    Usage(&'static str),
}
