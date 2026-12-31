//! Building blocks of the `starlink` binary, shared with its tests.

pub mod args;
pub mod bench;
pub mod commands;
pub mod error;
pub mod ui;

pub use error::CliError;
