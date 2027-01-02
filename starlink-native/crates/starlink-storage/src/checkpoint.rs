use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use redb::{
    Database, ReadableDatabase, ReadableTable, TableDefinition, TableHandle, WriteTransaction,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use starlink_protocol::{
    BlockBitSet, DeviceId, DeviceIdentity, Digest, DigestLedger, Manifest, TransferId, TransferPlan,
};

use crate::{SinkLayout, StorageError};

const INCOMING: TableDefinition<[u8; 16], &[u8]> = TableDefinition::new("incoming_v2");
const PROGRESS: TableDefinition<[u8; 16], &[u8]> = TableDefinition::new("incoming_progress_v2");
const DIGESTS: TableDefinition<([u8; 16], u32), [u8; 32]> =
    TableDefinition::new("incoming_digests_v2");
/// Checkpoints of protocol 1, which no current peer can continue.
const INCOMING_V1: TableDefinition<[u8; 16], &[u8]> = TableDefinition::new("incoming_v1");
const PROGRESS_V1: TableDefinition<[u8; 16], &[u8]> = TableDefinition::new("incoming_progress_v1");
const DIGESTS_V1: TableDefinition<([u8; 16], u32), [u8; 32]> =
    TableDefinition::new("incoming_digests_v1");
const OUTGOING: TableDefinition<[u8; 32], &[u8]> = TableDefinition::new("outgoing_v1");
const TRUSTED: TableDefinition<[u8; 32], &[u8]> = TableDefinition::new("trusted_peers_v1");
const SETTINGS: TableDefinition<&str, &[u8]> = TableDefinition::new("settings_v1");

const IDENTITY_KEY: &str = "device_seed";
/// The database holds little data; the default 1 GiB cache would defeat flat memory.
const CACHE_BYTES: usize = 4 * 1024 * 1024;

/// Static part of an incoming transfer's checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IncomingRecord {
    pub peer_id: DeviceId,
    pub peer_name: String,
    pub manifest: Manifest,
    pub layout: SinkLayout,
    /// Agreed with the sender; the bitmap counts blocks of this size.
    pub block_size: u32,
    /// Set when the user cancelled but cleanup had not finished.
    pub cancelled: bool,
}

/// A checkpoint loaded for resuming.
#[derive(Debug, Clone)]
pub struct IncomingState {
    pub record: IncomingRecord,
    pub received: BlockBitSet,
    pub digests: DigestLedger,
}

#[derive(Debug, Serialize, Deserialize)]
struct Progress {
    received: BlockBitSet,
    updated_ms: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct Outgoing {
    transfer_id: TransferId,
    updated_ms: u64,
}

/// A device the user confirmed once and wants to recognize.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedPeer {
    pub device_id: DeviceId,
    pub name: String,
}

/// What a startup sweep removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SweepReport {
    pub removed_transfers: usize,
}

/// ACID checkpoint database. All methods block; call them from an I/O worker.
#[derive(Debug)]
pub struct CheckpointStore {
    db: Database,
}

fn db<E: std::fmt::Display>(error: E) -> StorageError {
    StorageError::Database(error.to_string())
}

fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>, StorageError> {
    postcard::to_stdvec(value).map_err(db)
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, StorageError> {
    postcard::from_bytes(bytes).map_err(db)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

impl CheckpointStore {
    /// Opens `<state_dir>/starlink.redb`, creating it if needed.
    pub fn open(state_dir: &Path) -> Result<Self, StorageError> {
        std::fs::create_dir_all(state_dir).map_err(StorageError::io("cannot create", state_dir))?;
        restrict_permissions(state_dir)?;
        let mut builder = Database::builder();
        builder.set_cache_size(CACHE_BYTES);
        // Lets `starlink send` and `starlink receive` run side by side.
        #[cfg(any(target_os = "linux", target_vendor = "apple", windows))]
        builder.set_concurrency_mode(redb::ConcurrencyMode::MultiWriter);
        let database = builder
            .create(state_dir.join("starlink.redb"))
            .map_err(db)?;
        let tx = database.begin_write().map_err(db)?;
        drop_old_checkpoints(&tx)?;
        tx.open_table(INCOMING).map_err(db)?;
        tx.open_table(PROGRESS).map_err(db)?;
        tx.open_table(DIGESTS).map_err(db)?;
        tx.open_table(OUTGOING).map_err(db)?;
        tx.open_table(TRUSTED).map_err(db)?;
        tx.open_table(SETTINGS).map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(Self { db: database })
    }

    /// Loads this device's identity, generating it on first run.
    pub fn identity(&self) -> Result<DeviceIdentity, StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        let identity = {
            let mut table = tx.open_table(SETTINGS).map_err(db)?;
            let stored: Option<Vec<u8>> = table
                .get(IDENTITY_KEY)
                .map_err(db)?
                .map(|value| value.value().to_vec());
            match stored {
                Some(seed) => {
                    let seed = seed.try_into().map_err(|_| db("damaged device identity"))?;
                    DeviceIdentity::from_seed(seed)?
                }
                None => {
                    let identity = DeviceIdentity::generate()?;
                    table
                        .insert(IDENTITY_KEY, identity.seed().as_slice())
                        .map_err(db)?;
                    identity
                }
            }
        };
        tx.commit().map_err(db)?;
        Ok(identity)
    }

    /// Creates the checkpoint of a newly accepted transfer.
    pub fn insert_incoming(
        &self,
        id: TransferId,
        record: &IncomingRecord,
        total_blocks: u32,
    ) -> Result<(), StorageError> {
        let progress = Progress {
            received: BlockBitSet::new(total_blocks),
            updated_ms: now_ms(),
        };
        let tx = self.db.begin_write().map_err(db)?;
        {
            let mut table = tx.open_table(INCOMING).map_err(db)?;
            table.insert(id.0, encode(record)?.as_slice()).map_err(db)?;
            let mut table = tx.open_table(PROGRESS).map_err(db)?;
            table
                .insert(id.0, encode(&progress)?.as_slice())
                .map_err(db)?;
        }
        tx.commit().map_err(db)
    }

    /// Atomically stores the bitmap together with the digests of the blocks
    /// that were added since the previous commit. Does nothing for a transfer
    /// that was finished or removed in the meantime.
    pub fn commit_progress(
        &self,
        id: TransferId,
        received: &BlockBitSet,
        new_digests: &[(u32, Digest)],
    ) -> Result<(), StorageError> {
        let progress = Progress {
            received: received.clone(),
            updated_ms: now_ms(),
        };
        let tx = self.db.begin_write().map_err(db)?;
        let known = tx
            .open_table(INCOMING)
            .map_err(db)?
            .get(id.0)
            .map_err(db)?
            .is_some();
        if !known {
            return tx.abort().map_err(db);
        }
        {
            let mut table = tx.open_table(PROGRESS).map_err(db)?;
            table
                .insert(id.0, encode(&progress)?.as_slice())
                .map_err(db)?;
            let mut table = tx.open_table(DIGESTS).map_err(db)?;
            for (index, digest) in new_digests {
                table.insert((id.0, *index), *digest).map_err(db)?;
            }
        }
        tx.commit().map_err(db)
    }

    /// Loads a checkpoint. Cancelled ones are treated as absent.
    pub fn load_incoming(&self, id: TransferId) -> Result<Option<IncomingState>, StorageError> {
        let tx = self.db.begin_read().map_err(db)?;
        let records = tx.open_table(INCOMING).map_err(db)?;
        let Some(raw) = records.get(id.0).map_err(db)? else {
            return Ok(None);
        };
        let record: IncomingRecord = decode(raw.value())?;
        if record.cancelled {
            return Ok(None);
        }
        let total = TransferPlan::new(&record.manifest, record.block_size)?.total_blocks();
        let mut received = match tx.open_table(PROGRESS).map_err(db)?.get(id.0).map_err(db)? {
            Some(raw) => decode::<Progress>(raw.value())?.received,
            None => BlockBitSet::new(total),
        };
        received.validate(total)?;
        let mut digests = DigestLedger::new(total);
        let table = tx.open_table(DIGESTS).map_err(db)?;
        for row in table.range((id.0, 0)..=(id.0, u32::MAX)).map_err(db)? {
            let (key, value) = row.map_err(db)?;
            digests.record(key.value().1, value.value());
        }
        let unknown: Vec<u32> = received
            .iter_set()
            .filter(|index| digests.get(*index).is_none())
            .collect();
        for index in unknown {
            received.remove(index);
        }
        Ok(Some(IncomingState {
            record,
            received,
            digests,
        }))
    }

    /// Marks a transfer as cancelled so that a crash during cleanup is finished
    /// by the next startup sweep.
    pub fn mark_cancelled(&self, id: TransferId) -> Result<(), StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        {
            let mut table = tx.open_table(INCOMING).map_err(db)?;
            let raw = table
                .get(id.0)
                .map_err(db)?
                .map(|value| value.value().to_vec());
            if let Some(raw) = raw {
                let mut record: IncomingRecord = decode(&raw)?;
                record.cancelled = true;
                table
                    .insert(id.0, encode(&record)?.as_slice())
                    .map_err(db)?;
            }
        }
        tx.commit().map_err(db)
    }

    pub fn remove_incoming(&self, id: TransferId) -> Result<(), StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        {
            tx.open_table(INCOMING)
                .map_err(db)?
                .remove(id.0)
                .map_err(db)?;
            tx.open_table(PROGRESS)
                .map_err(db)?
                .remove(id.0)
                .map_err(db)?;
            let mut digests = tx.open_table(DIGESTS).map_err(db)?;
            digests
                .retain_in((id.0, 0)..=(id.0, u32::MAX), |_, _| false)
                .map_err(db)?;
        }
        tx.commit().map_err(db)
    }

    /// Ids of all checkpoints, including cancelled ones awaiting cleanup.
    pub fn incoming_ids(&self) -> Result<Vec<TransferId>, StorageError> {
        let tx = self.db.begin_read().map_err(db)?;
        let table = tx.open_table(INCOMING).map_err(db)?;
        table
            .iter()
            .map_err(db)?
            .map(|row| row.map(|(key, _)| TransferId(key.value())).map_err(db))
            .collect()
    }

    /// Deletes part files and checkpoints that were cancelled or not touched
    /// within `ttl`, and forgets equally old outgoing ids.
    pub fn sweep(&self, ttl: Duration) -> Result<SweepReport, StorageError> {
        let deadline = now_ms().saturating_sub(ttl.as_millis() as u64);
        let mut stale = Vec::new();
        {
            let tx = self.db.begin_read().map_err(db)?;
            let progress = tx.open_table(PROGRESS).map_err(db)?;
            for row in tx.open_table(INCOMING).map_err(db)?.iter().map_err(db)? {
                let (key, value) = row.map_err(db)?;
                let id = TransferId(key.value());
                let updated = match progress.get(id.0).map_err(db)? {
                    Some(raw) => decode::<Progress>(raw.value()).map_or(0, |p| p.updated_ms),
                    None => 0,
                };
                match decode::<IncomingRecord>(value.value()) {
                    Ok(record) if record.cancelled || updated < deadline => {
                        stale.push((id, Some(record.layout)));
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(%id, %error, "dropping unreadable checkpoint");
                        stale.push((id, None));
                    }
                }
            }
        }
        for (id, layout) in &stale {
            if let Some(layout) = layout {
                layout.remove_parts();
            }
            self.remove_incoming(*id)?;
        }
        let tx = self.db.begin_write().map_err(db)?;
        tx.open_table(OUTGOING)
            .map_err(db)?
            .retain(|_, raw| {
                decode::<Outgoing>(raw).is_ok_and(|entry| entry.updated_ms >= deadline)
            })
            .map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(SweepReport {
            removed_transfers: stale.len(),
        })
    }

    /// Returns the id to use for sending `fingerprint`: the one from an earlier
    /// unfinished attempt, so the receiver can resume, or a fresh one.
    pub fn outgoing_id(
        &self,
        fingerprint: Digest,
        taken: &[TransferId],
    ) -> Result<TransferId, StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        let id = {
            let mut table = tx.open_table(OUTGOING).map_err(db)?;
            let known = table
                .get(fingerprint)
                .map_err(db)?
                .and_then(|raw| decode::<Outgoing>(raw.value()).ok());
            let transfer_id = match known {
                Some(entry) if !taken.contains(&entry.transfer_id) => entry.transfer_id,
                _ => TransferId::random()?,
            };
            let entry = Outgoing {
                transfer_id,
                updated_ms: now_ms(),
            };
            table
                .insert(fingerprint, encode(&entry)?.as_slice())
                .map_err(db)?;
            transfer_id
        };
        tx.commit().map_err(db)?;
        Ok(id)
    }

    /// Forgets `id`. A newer id for the same content stays.
    pub fn remove_outgoing(&self, fingerprint: Digest, id: TransferId) -> Result<(), StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        {
            let mut table = tx.open_table(OUTGOING).map_err(db)?;
            let known = table
                .get(fingerprint)
                .map_err(db)?
                .and_then(|raw| decode::<Outgoing>(raw.value()).ok());
            if known.is_some_and(|entry| entry.transfer_id == id) {
                table.remove(fingerprint).map_err(db)?;
            }
        }
        tx.commit().map_err(db)
    }

    pub fn trust(&self, peer: &TrustedPeer) -> Result<(), StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        tx.open_table(TRUSTED)
            .map_err(db)?
            .insert(peer.device_id.0, encode(peer)?.as_slice())
            .map_err(db)?;
        tx.commit().map_err(db)
    }

    pub fn untrust(&self, device_id: DeviceId) -> Result<bool, StorageError> {
        let tx = self.db.begin_write().map_err(db)?;
        let removed = tx
            .open_table(TRUSTED)
            .map_err(db)?
            .remove(device_id.0)
            .map_err(db)?
            .is_some();
        tx.commit().map_err(db)?;
        Ok(removed)
    }

    pub fn is_trusted(&self, device_id: DeviceId) -> Result<bool, StorageError> {
        let tx = self.db.begin_read().map_err(db)?;
        let table = tx.open_table(TRUSTED).map_err(db)?;
        Ok(table.get(device_id.0).map_err(db)?.is_some())
    }

    pub fn trusted_peers(&self) -> Result<Vec<TrustedPeer>, StorageError> {
        let tx = self.db.begin_read().map_err(db)?;
        let table = tx.open_table(TRUSTED).map_err(db)?;
        table
            .iter()
            .map_err(db)?
            .map(|row| decode(row.map_err(db)?.1.value()))
            .collect()
    }
}

/// Removes the part files and tables that a version 1 app left unfinished.
fn drop_old_checkpoints(tx: &WriteTransaction) -> Result<(), StorageError> {
    let exists = tx
        .list_tables()
        .map_err(db)?
        .any(|table| table.name() == INCOMING_V1.name());
    if !exists {
        return Ok(());
    }
    {
        let table = tx.open_table(INCOMING_V1).map_err(db)?;
        for row in table.iter().map_err(db)? {
            let (_, raw) = row.map_err(db)?;
            type RecordV1 = (DeviceId, String, Manifest, SinkLayout, bool);
            if let Ok((_, _, _, layout, _)) = decode::<RecordV1>(raw.value()) {
                layout.remove_parts();
            }
        }
    }
    tx.delete_table(INCOMING_V1).map_err(db)?;
    tx.delete_table(PROGRESS_V1).map_err(db)?;
    tx.delete_table(DIGESTS_V1).map_err(db)?;
    Ok(())
}

#[cfg(unix)]
fn restrict_permissions(dir: &Path) -> Result<(), StorageError> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        .map_err(StorageError::io("cannot protect", dir))
}

#[cfg(not(unix))]
fn restrict_permissions(_dir: &Path) -> Result<(), StorageError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use starlink_protocol::{FileEntry, hash_block};

    fn record(out_dir: &Path) -> IncomingRecord {
        IncomingRecord {
            peer_id: DeviceId([1; 32]),
            peer_name: "peer".into(),
            manifest: Manifest {
                content: Default::default(),
                files: vec![FileEntry {
                    path: "f".into(),
                    size: 20 * 1024 * 1024,
                    modified_ms: 0,
                }],
                empty_dirs: vec![],
            },
            layout: SinkLayout {
                out_dir: out_dir.to_owned(),
                files: vec!["f".into()],
                ..SinkLayout::default()
            },
            block_size: 4 * 1024 * 1024,
            cancelled: false,
        }
    }

    #[test]
    fn progress_survives_reopen() -> Result<(), StorageError> {
        let dir = tempfile::tempdir().map_err(StorageError::io("t", ""))?;
        let id = TransferId::random()?;
        let device = {
            let store = CheckpointStore::open(dir.path())?;
            store.insert_incoming(id, &record(dir.path()), 5)?;
            let mut received = BlockBitSet::new(5);
            received.insert(1);
            received.insert(4);
            // Block 4 has no digest, so it must not be trusted on load.
            store.commit_progress(id, &received, &[(1, hash_block(b"x"))])?;
            store.identity()?.id()
        };
        let store = CheckpointStore::open(dir.path())?;
        assert_eq!(store.identity()?.id(), device);
        let state = store.load_incoming(id)?.ok_or(StorageError::WorkerFailed)?;
        assert_eq!(state.received.iter_set().collect::<Vec<_>>(), [1]);
        assert_eq!(state.digests.get(1), Some(hash_block(b"x")));
        store.remove_incoming(id)?;
        assert!(store.load_incoming(id)?.is_none());
        Ok(())
    }

    #[test]
    fn checkpoints_of_version_1_are_cleaned_up() -> Result<(), StorageError> {
        let dir = tempfile::tempdir().map_err(StorageError::io("t", ""))?;
        let part = dir.path().join("f.starlink.part");
        std::fs::write(&part, b"x").map_err(StorageError::io("t", ""))?;
        {
            let old = record(dir.path());
            let raw = encode(&(old.peer_id, old.peer_name, old.manifest, old.layout, false))?;
            let database = Database::create(dir.path().join("starlink.redb")).map_err(db)?;
            let tx = database.begin_write().map_err(db)?;
            tx.open_table(INCOMING_V1)
                .map_err(db)?
                .insert([7; 16], raw.as_slice())
                .map_err(db)?;
            tx.commit().map_err(db)?;
        }
        let store = CheckpointStore::open(dir.path())?;
        assert!(!part.exists());
        assert!(store.incoming_ids()?.is_empty());
        drop(store);
        CheckpointStore::open(dir.path())?;
        Ok(())
    }

    #[test]
    fn sweep_removes_cancelled_and_expired_only() -> Result<(), StorageError> {
        let dir = tempfile::tempdir().map_err(StorageError::io("t", ""))?;
        let out = tempfile::tempdir().map_err(StorageError::io("t", ""))?;
        let store = CheckpointStore::open(dir.path())?;
        let part = out.path().join("f.starlink.part");
        std::fs::write(&part, b"x").map_err(StorageError::io("t", ""))?;
        let id = TransferId::random()?;
        store.insert_incoming(id, &record(out.path()), 5)?;
        let day = Duration::from_secs(86_400);
        assert_eq!(store.sweep(day)?.removed_transfers, 0);
        assert!(part.exists());
        store.mark_cancelled(id)?;
        assert!(store.load_incoming(id)?.is_none());
        assert_eq!(store.sweep(day)?.removed_transfers, 1);
        assert!(!part.exists());
        assert!(store.incoming_ids()?.is_empty());
        Ok(())
    }

    #[test]
    fn outgoing_ids_are_stable_until_finished() -> Result<(), StorageError> {
        let dir = tempfile::tempdir().map_err(StorageError::io("t", ""))?;
        let store = CheckpointStore::open(dir.path())?;
        let first = store.outgoing_id([1; 32], &[])?;
        assert_eq!(store.outgoing_id([1; 32], &[])?, first);
        let second = store.outgoing_id([1; 32], &[first])?;
        assert_ne!(second, first);
        store.remove_outgoing([1; 32], first)?;
        assert_eq!(store.outgoing_id([1; 32], &[])?, second);
        store.remove_outgoing([1; 32], second)?;
        assert_ne!(store.outgoing_id([1; 32], &[])?, second);
        let peer = TrustedPeer {
            device_id: DeviceId([2; 32]),
            name: "phone".into(),
        };
        store.trust(&peer)?;
        assert!(store.is_trusted(peer.device_id)?);
        assert_eq!(store.trusted_peers()?, std::slice::from_ref(&peer));
        assert!(store.untrust(peer.device_id)?);
        Ok(())
    }
}
