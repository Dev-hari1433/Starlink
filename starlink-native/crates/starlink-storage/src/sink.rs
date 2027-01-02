use std::{
    collections::{BTreeSet, HashMap},
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use starlink_protocol::{
    BlockBitSet, BlockLayout, DigestLedger, Manifest, TransferPlan, hash_block,
    plan::{decode_bundle, encode_bundle},
};

use crate::{
    StorageError,
    paths::{free_variation, part_path, place},
    platform::{clear_sparse, free_space, is_transient_lock, preallocate, retry_while},
};

/// Open handles tolerated before a finished file is synced and closed inline.
const MAX_OPEN_FILES: usize = 128;
/// Threads used to sync and rename files at the end of a transfer.
const FINALIZE_THREADS: usize = 8;

/// Serializes name reservation between concurrent transfers in this process.
static PLACEMENT: Mutex<()> = Mutex::new(());

/// Where an incoming transfer lives on disk. Persisted with the checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SinkLayout {
    pub out_dir: PathBuf,
    /// Final path of each manifest file, relative to `out_dir`.
    pub files: Vec<String>,
    pub empty_dirs: Vec<String>,
    /// Directories that did not exist before, parents first.
    pub created_dirs: Vec<PathBuf>,
}

/// Destination of verified blocks.
#[derive(Debug)]
pub enum BlockSink {
    Disk(DiskSink),
    /// Verify and drop; used to measure the wire without the disk.
    Discard,
}

/// Writes blocks into pre-allocated `.starlink.part` files.
#[derive(Debug)]
pub struct DiskSink {
    manifest: Arc<Manifest>,
    plan: Arc<TransferPlan>,
    layout: SinkLayout,
    open: Mutex<OpenFiles>,
}

#[derive(Debug, Default)]
struct OpenFiles {
    handles: HashMap<u32, OpenFile>,
}

#[derive(Debug)]
struct OpenFile {
    file: Arc<File>,
    dirty: bool,
}

impl BlockSink {
    /// Writes one block whose digest was already verified. Blocking.
    pub fn write_block(&self, index: u32, payload: &[u8]) -> Result<(), StorageError> {
        match self {
            Self::Disk(sink) => sink.write_block(index, payload),
            Self::Discard => Ok(()),
        }
    }
}

impl DiskSink {
    /// Reserves names, calls `persist` with the layout, then creates and
    /// pre-allocates every part file. Blocking.
    ///
    /// The layout is persisted first, so a crash in between can never leave
    /// part files that no checkpoint knows about.
    pub fn create(
        manifest: Arc<Manifest>,
        plan: Arc<TransferPlan>,
        out_dir: &Path,
        persist: impl FnOnce(&SinkLayout) -> Result<(), StorageError>,
    ) -> Result<Self, StorageError> {
        fs::create_dir_all(out_dir).map_err(StorageError::io("cannot create", out_dir))?;
        check_space(out_dir, manifest.total_bytes())?;
        let guard = PLACEMENT.lock().unwrap_or_else(PoisonError::into_inner);
        let placement = place(&manifest, out_dir)?;
        let mut layout = SinkLayout {
            out_dir: out_dir.to_owned(),
            files: placement.files,
            empty_dirs: placement.empty_dirs,
            created_dirs: Vec::new(),
        };
        let dirs = layout.needed_dirs();
        layout.created_dirs = dirs.iter().filter(|dir| !dir.exists()).cloned().collect();
        persist(&layout)?;
        let sink = Self {
            manifest,
            plan,
            layout,
            open: Mutex::default(),
        };
        let created = sink.create_parts(&dirs);
        drop(guard);
        if let Err(error) = created {
            sink.discard();
            return Err(error);
        }
        Ok(sink)
    }

    /// Reopens a layout loaded from a checkpoint.
    pub fn reopen(manifest: Arc<Manifest>, plan: Arc<TransferPlan>, layout: SinkLayout) -> Self {
        Self {
            manifest,
            plan,
            layout,
            open: Mutex::default(),
        }
    }

    fn create_parts(&self, dirs: &BTreeSet<PathBuf>) -> Result<(), StorageError> {
        for dir in dirs {
            fs::create_dir_all(dir).map_err(StorageError::io("cannot create", dir))?;
        }
        for (file_id, entry) in self.manifest.files.iter().enumerate() {
            let part = part_path(&self.layout.target(file_id)?);
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&part)
                .map_err(StorageError::io("cannot create", &part))?;
            if entry.size > 0 {
                preallocate(&file, entry.size)
                    .map_err(StorageError::io("cannot allocate", &part))?;
            }
        }
        Ok(())
    }

    fn write_block(&self, index: u32, payload: &[u8]) -> Result<(), StorageError> {
        let block = self.plan.block(index)?;
        match &block.layout {
            BlockLayout::File { file_id, offset } => {
                let (file, part) = self.open_part(*file_id)?;
                write_all_at(&file, payload, *offset)
                    .map_err(StorageError::io("cannot write", &part))?;
                self.mark_dirty(*file_id)
            }
            BlockLayout::Bundle { file_ids } => {
                for bundled in decode_bundle(&self.manifest, file_ids, payload)? {
                    let part = part_path(&self.layout.target(bundled.file_id as usize)?);
                    let file = OpenOptions::new()
                        .write(true)
                        .create(true)
                        .truncate(false)
                        .open(&part)
                        .map_err(StorageError::io("cannot open", &part))?;
                    write_all_at(&file, bundled.data, 0)
                        .and_then(|()| file.set_len(bundled.data.len() as u64))
                        .map_err(StorageError::io("cannot write", &part))?;
                }
                Ok(())
            }
        }
    }

    fn open_part(&self, file_id: u32) -> Result<(Arc<File>, PathBuf), StorageError> {
        let part = part_path(&self.layout.target(file_id as usize)?);
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(entry) = open.handles.get(&file_id) {
            return Ok((entry.file.clone(), part));
        }
        let file = Arc::new(
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&part)
                .map_err(StorageError::io("cannot open", &part))?,
        );
        open.handles.insert(
            file_id,
            OpenFile {
                file: file.clone(),
                dirty: false,
            },
        );
        Ok((file, part))
    }

    fn mark_dirty(&self, file_id: u32) -> Result<(), StorageError> {
        let crowded = {
            let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(entry) = open.handles.get_mut(&file_id) {
                entry.dirty = true;
            }
            open.handles.len() > MAX_OPEN_FILES
        };
        if crowded { self.sync_dirty() } else { Ok(()) }
    }

    /// Pushes written data of large files to the device and closes idle handles,
    /// which keeps write-back smooth and the final sync short. Blocking.
    pub fn sync_dirty(&self) -> Result<(), StorageError> {
        let work: Vec<(u32, Arc<File>)> = {
            let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
            // A handle that saw no write since the previous sync is finished or idle.
            open.handles
                .retain(|_, entry| entry.dirty || Arc::strong_count(&entry.file) > 1);
            open.handles
                .iter_mut()
                .filter_map(|(file_id, entry)| {
                    std::mem::take(&mut entry.dirty).then(|| (*file_id, entry.file.clone()))
                })
                .collect()
        };
        for (file_id, file) in work {
            let path = self.layout.target(file_id as usize)?;
            file.sync_data()
                .map_err(StorageError::io("cannot sync", path))?;
        }
        Ok(())
    }

    /// After a restart, re-hashes blocks the checkpoint claims are on disk and
    /// clears the bits of any that did not survive (for example a power loss).
    /// Purely local; nothing is sent. Blocking.
    pub fn audit(
        &self,
        received: &mut BlockBitSet,
        digests: &DigestLedger,
        scratch: &mut [u8],
    ) -> Result<(), StorageError> {
        let claimed: Vec<u32> = received.iter_set().collect();
        for index in claimed {
            let block = self.plan.block(index)?;
            let out = scratch
                .get_mut(..block.payload_len as usize)
                .ok_or(StorageError::CorruptBlock(index))?;
            let intact = self.read_back(&block.layout, out).is_ok()
                && digests.get(index) == Some(hash_block(out));
            if !intact {
                received.remove(index);
            }
        }
        Ok(())
    }

    fn read_back(&self, layout: &BlockLayout, out: &mut [u8]) -> Result<(), StorageError> {
        let read = |file_id: u32, offset: u64, out: &mut [u8]| {
            let target = self.layout.target(file_id as usize)?;
            let part = part_path(&target);
            // A crash while finalizing may already have renamed this file.
            let file = File::open(&part)
                .or_else(|_| File::open(&target))
                .map_err(StorageError::io("cannot open", &part))?;
            read_exact_at(&file, out, offset).map_err(StorageError::io("cannot read", &part))
        };
        match layout {
            BlockLayout::File { file_id, offset } => read(*file_id, *offset, out),
            BlockLayout::Bundle { file_ids } => {
                encode_bundle(&self.manifest, file_ids, out, |file_id, body| {
                    read(file_id, 0, body)
                })
                .map_err(|_| StorageError::CorruptBlock(0))
            }
        }
    }

    /// Syncs every part file and atomically renames it into place. Returns the
    /// final paths. Safe to repeat after a crash in the middle. Blocking.
    pub fn finalize(&self) -> Result<Vec<PathBuf>, StorageError> {
        {
            let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
            open.handles.clear();
        }
        for dir in &self.layout.empty_dirs {
            let dir = self.layout.out_dir.join(dir);
            fs::create_dir_all(&dir).map_err(StorageError::io("cannot create", &dir))?;
        }
        let count = self.manifest.files.len();
        let chunk = count.div_ceil(FINALIZE_THREADS).max(1);
        let results: Vec<Result<Vec<PathBuf>, StorageError>> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..count)
                .step_by(chunk)
                .map(|start| {
                    scope.spawn(move || {
                        (start..(start + chunk).min(count))
                            .map(|file_id| self.finalize_file(file_id))
                            .collect()
                    })
                })
                .collect();
            workers
                .into_iter()
                .map(|worker| worker.join().unwrap_or(Err(StorageError::WorkerFailed)))
                .collect()
        });
        let mut paths = Vec::with_capacity(count);
        for result in results {
            paths.extend(result?);
        }
        let parents: BTreeSet<&Path> = paths.iter().filter_map(|path| path.parent()).collect();
        for parent in parents {
            sync_dir(parent);
        }
        Ok(paths)
    }

    fn finalize_file(&self, file_id: usize) -> Result<PathBuf, StorageError> {
        let target = self.layout.target(file_id)?;
        let part = part_path(&target);
        let file = match OpenOptions::new().read(true).write(true).open(&part) {
            Ok(file) => file,
            // A previous finalize was interrupted after this rename.
            Err(error) if error.kind() == io::ErrorKind::NotFound && target.is_file() => {
                return Ok(target);
            }
            Err(error) => return Err(StorageError::io("cannot open", &part)(error)),
        };
        if let Some(entry) = self.manifest.files.get(file_id)
            && let Ok(ms) = u64::try_from(entry.modified_ms)
            && ms > 0
        {
            // Cosmetic; some filesystems refuse it.
            let _ = file.set_modified(UNIX_EPOCH + Duration::from_millis(ms));
        }
        clear_sparse(&file);
        file.sync_data()
            .map_err(StorageError::io("cannot sync", &part))?;
        drop(file);
        // The name was free when the transfer started; never overwrite a file
        // that appeared in the meantime.
        let target = if target.symlink_metadata().is_ok() {
            free_variation(&target)
        } else {
            target
        };
        retry_while(is_transient_lock, || fs::rename(&part, &target))
            .map_err(StorageError::io("cannot rename", &part))?;
        Ok(target)
    }

    /// Deletes part files and any directory this transfer created. Blocking.
    pub fn discard(&self) {
        {
            let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
            open.handles.clear();
        }
        self.layout.remove_parts();
    }

    pub fn layout(&self) -> &SinkLayout {
        &self.layout
    }
}

impl SinkLayout {
    fn target(&self, file_id: usize) -> Result<PathBuf, StorageError> {
        self.files
            .get(file_id)
            .map(|relative| self.out_dir.join(relative))
            .ok_or(StorageError::WorkerFailed)
    }

    fn needed_dirs(&self) -> BTreeSet<PathBuf> {
        let mut dirs = BTreeSet::new();
        let parents = self
            .files
            .iter()
            .filter_map(|file| Path::new(file).parent());
        for dir in parents.chain(self.empty_dirs.iter().map(Path::new)) {
            for ancestor in dir.ancestors() {
                if ancestor.as_os_str().is_empty() || !dirs.insert(self.out_dir.join(ancestor)) {
                    break;
                }
            }
        }
        dirs
    }

    /// Best-effort removal of everything unfinished. Finished files are kept.
    pub fn remove_parts(&self) {
        // One stubborn lock is waited out; a whole folder of them is not.
        let mut patient = true;
        for relative in &self.files {
            let part = part_path(&self.out_dir.join(relative));
            let removed = retry_while(
                |error| patient && is_transient_lock(error),
                || fs::remove_file(&part),
            );
            if let Err(error) = removed
                && error.kind() != io::ErrorKind::NotFound
            {
                patient = false;
                tracing::warn!(path = %part.display(), %error, "cannot remove part file");
            }
        }
        for dir in self.created_dirs.iter().rev() {
            // Fails when the user put something there, which is what we want.
            let _ = fs::remove_dir(dir);
        }
    }
}

/// Fails unless `dir` has room for `needed` more bytes.
pub fn check_space(dir: &Path, needed: u64) -> Result<(), StorageError> {
    let available = free_space(dir).map_err(StorageError::io("cannot inspect", dir))?;
    if available < needed {
        return Err(StorageError::InsufficientSpace { needed, available });
    }
    Ok(())
}

#[cfg(unix)]
fn sync_dir(dir: &Path) {
    if let Err(error) = File::open(dir).and_then(|handle| handle.sync_all()) {
        tracing::debug!(path = %dir.display(), %error, "directory sync not supported");
    }
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) {}

#[cfg(unix)]
pub(crate) fn read_exact_at(file: &File, out: &mut [u8], offset: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, out, offset)
}

#[cfg(unix)]
fn write_all_at(file: &File, data: &[u8], offset: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, data, offset)
}

#[cfg(windows)]
pub(crate) fn read_exact_at(file: &File, mut out: &mut [u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !out.is_empty() {
        match file.seek_read(out, offset) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(read) => {
                out = &mut out[read..];
                offset += read as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(windows)]
fn write_all_at(file: &File, mut data: &[u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !data.is_empty() {
        match file.seek_write(data, offset) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(written) => {
                data = &data[written..];
                offset += written as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{PayloadSource, SourceSet};
    use starlink_protocol::BLOCK_SIZE;

    fn sample(root: &Path) -> Result<SourceSet, StorageError> {
        let io = |e| StorageError::io("test", root)(e);
        fs::create_dir_all(root.join("tree/deep/empty")).map_err(io)?;
        fs::write(root.join("tree/a.txt"), b"alpha").map_err(|e| StorageError::io("t", root)(e))?;
        fs::write(root.join("tree/deep/zero"), b"").map_err(|e| StorageError::io("t", root)(e))?;
        let big: Vec<u8> = (0..BLOCK_SIZE + 77).map(|i| (i % 251) as u8).collect();
        fs::write(root.join("tree/big.bin"), big).map_err(|e| StorageError::io("t", root)(e))?;
        SourceSet::scan(&[PayloadSource::Path(root.join("tree"))])
    }

    fn copy(
        source: &SourceSet,
        sink: &DiskSink,
        blocks: &[u32],
    ) -> Result<DigestLedger, StorageError> {
        let mut ledger = DigestLedger::new(source.plan().total_blocks());
        for index in blocks {
            let mut slab = vec![0; source.plan().block(*index)?.payload_len as usize];
            source.read_block(*index, &mut slab)?;
            ledger.record(*index, hash_block(&slab));
            sink.write_block(*index, &slab)?;
        }
        Ok(ledger)
    }

    #[test]
    fn disk_round_trip_preserves_tree() -> Result<(), StorageError> {
        let (src, dst) = (
            tempfile::tempdir().map_err(StorageError::io("t", ""))?,
            tempfile::tempdir().map_err(StorageError::io("t", ""))?,
        );
        let source = sample(src.path())?;
        let sink = DiskSink::create(
            source.manifest().clone(),
            source.plan().clone(),
            dst.path(),
            |_| Ok(()),
        )?;
        let all: Vec<u32> = (0..source.plan().total_blocks()).collect();
        copy(&source, &sink, &all)?;
        sink.sync_dirty()?;
        sink.finalize()?;
        for name in ["tree/a.txt", "tree/deep/zero", "tree/big.bin"] {
            assert_eq!(
                fs::read(src.path().join(name)).ok(),
                fs::read(dst.path().join(name)).ok(),
                "{name}"
            );
        }
        assert!(dst.path().join("tree/deep/empty").is_dir());
        assert!(!part_path(&dst.path().join("tree/a.txt")).exists());
        // Finalizing again after an interrupted rename is harmless.
        assert_eq!(sink.finalize()?.len(), 3);
        source.verify_unchanged()?;
        fs::write(src.path().join("tree/a.txt"), b"beta!!").map_err(StorageError::io("t", ""))?;
        assert!(matches!(
            source.verify_unchanged(),
            Err(StorageError::SourceChanged(_))
        ));
        Ok(())
    }

    #[test]
    fn audit_clears_lost_blocks_and_discard_leaves_nothing() -> Result<(), StorageError> {
        let (src, dst) = (
            tempfile::tempdir().map_err(StorageError::io("t", ""))?,
            tempfile::tempdir().map_err(StorageError::io("t", ""))?,
        );
        let source = sample(src.path())?;
        let sink = DiskSink::create(
            source.manifest().clone(),
            source.plan().clone(),
            dst.path(),
            |_| Ok(()),
        )?;
        let total = source.plan().total_blocks();
        let all: Vec<u32> = (0..total).collect();
        let ledger = copy(&source, &sink, &all)?;
        let mut received = BlockBitSet::new(total);
        all.iter().for_each(|index| {
            received.insert(*index);
        });
        let mut scratch = vec![0; BLOCK_SIZE];
        sink.audit(&mut received, &ledger, &mut scratch)?;
        assert!(received.is_complete());
        let file = OpenOptions::new()
            .write(true)
            .open(part_path(&dst.path().join("tree/big.bin")))
            .map_err(StorageError::io("t", ""))?;
        write_all_at(&file, &[0xFF], BLOCK_SIZE as u64 + 3).map_err(StorageError::io("t", ""))?;
        sink.audit(&mut received, &ledger, &mut scratch)?;
        assert_eq!(received.iter_missing().count(), 1);
        sink.discard();
        assert_eq!(fs::read_dir(dst.path()).map(Iterator::count).ok(), Some(0));
        Ok(())
    }

    #[test]
    fn space_is_checked_up_front() {
        let error = check_space(&std::env::temp_dir(), u64::MAX);
        assert!(matches!(error, Err(StorageError::InsufficientSpace { .. })));
    }
}
