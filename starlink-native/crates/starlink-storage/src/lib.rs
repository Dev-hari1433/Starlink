//! Bounded memory, positioned disk I/O and crash-safe checkpoints.
//!
//! Everything that touches a disk here is blocking by design; callers run it
//! through [`IoPool`], never on an async worker thread.

pub mod checkpoint;
pub mod direct;
pub mod documents;
pub mod error;
pub mod io_pool;
pub mod paths;
pub mod platform;
pub mod pool;
pub mod sink;
pub mod source;

pub use checkpoint::{CheckpointStore, IncomingRecord, IncomingState, SweepReport, TrustedPeer};
pub use direct::{WriteSpeed, set_direct_opener};
pub use documents::{Document, DocumentAccess, set_document_access};
pub use error::StorageError;
pub use io_pool::IoPool;
pub use paths::{PART_SUFFIX, sanitize_relative};
pub use pool::{MemoryProfile, Slab, SlabPool, SlabPoolStats};
pub use sink::{Allocation, BlockSink, DiskSink, SinkLayout};
pub use source::{PayloadSource, SourceSet};
