use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use starlink_protocol::{
    BlockBitSet, BlockLayout, DigestLedger, Manifest, TransferPlan, hash_block,
    plan::{decode_bundle, encode_bundle},
};

use crate::{
    StorageError, direct,
    paths::{free_variation, part_path, place},
    platform::{clear_sparse, free_space, is_transient_lock, preallocate, retry_while},
};

/// Open handles kept for files that are not finished yet.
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
    Disk(Box<DiskSink>),
    /// Verify and drop; used to measure the wire without the disk.
    Discard,
}

/// How disk space for a new file is claimed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Allocation {
    /// The full length at once, so that lanes may write anywhere in the file.
    #[default]
    Reserve,
    /// The file grows as it is written from start to end. Reserving space on
    /// Android's shared storage can mean filling it with zeros first.
    Append,
}

/// Writes blocks into `.starlink.part` files.
#[derive(Debug)]
pub struct DiskSink {
    manifest: Arc<Manifest>,
    plan: Arc<TransferPlan>,
    layout: SinkLayout,
    open: Mutex<HashMap<u32, Arc<File>>>,
    written: Mutex<Written>,
}

/// What is on disk already, to know when a file is complete.
#[derive(Debug)]
struct Written {
    blocks: BlockBitSet,
    /// Blocks each file still needs, for files written to in this run.
    missing: HashMap<u32, u32>,
    /// Files that need no further sync.
    synced: HashSet<u32>,
}

impl Written {
    fn new(blocks: BlockBitSet) -> Mutex<Self> {
        Mutex::new(Self {
            blocks,
            missing: HashMap::new(),
            synced: HashSet::new(),
        })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl BlockSink {
    /// Writes one block whose digest was already verified. Returns the file
    /// that became complete, which should be passed to
    /// [`DiskSink::sync_file`] soon. Blocking.
    pub fn write_block(&self, index: u32, payload: &[u8]) -> Result<Option<u32>, StorageError> {
        match self {
            Self::Disk(sink) => sink.write_block(index, payload),
            Self::Discard => Ok(None),
        }
    }
}

impl DiskSink {
    /// Reserves names, calls `persist` with the layout, then creates every part
    /// file. Blocking.
    ///
    /// The layout is persisted first, so a crash in between can never leave
    /// part files that no checkpoint knows about.
    pub fn create(
        manifest: Arc<Manifest>,
        plan: Arc<TransferPlan>,
        out_dir: &Path,
        allocation: Allocation,
        persist: impl FnOnce(&SinkLayout) -> Result<(), StorageError>,
    ) -> Result<Self, StorageError> {
        fs::create_dir_all(out_dir).map_err(StorageError::io("cannot create", out_dir))?;
        check_space(out_dir, manifest.total_bytes())?;
        let guard = lock(&PLACEMENT);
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
            written: Written::new(BlockBitSet::new(plan.total_blocks())),
            manifest,
            plan,
            layout,
            open: Mutex::default(),
        };
        let created = sink.create_parts(&dirs, allocation);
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
            written: Written::new(BlockBitSet::new(plan.total_blocks())),
            manifest,
            plan,
            layout,
            open: Mutex::default(),
        }
    }

    fn create_parts(
        &self,
        dirs: &BTreeSet<PathBuf>,
        allocation: Allocation,
    ) -> Result<(), StorageError> {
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
            if entry.size > 0 && allocation == Allocation::Reserve {
                preallocate(&file, entry.size)
                    .map_err(StorageError::io("cannot allocate", &part))?;
            }
        }
        Ok(())
    }

    fn write_block(&self, index: u32, payload: &[u8]) -> Result<Option<u32>, StorageError> {
        let block = self.plan.block(index)?;
        match &block.layout {
            BlockLayout::File { file_id, offset } => {
                let (file, part) = self.open_part(*file_id)?;
                write_all_at(&file, payload, *offset)
                    .map_err(StorageError::io("cannot write", &part))?;
                drop(file);
                Ok(self.count_block(index, *file_id, *offset))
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
                Ok(None)
            }
        }
    }

    fn open_part(&self, file_id: u32) -> Result<(Arc<File>, PathBuf), StorageError> {
        let part = part_path(&self.layout.target(file_id as usize)?);
        let mut open = lock(&self.open);
        if let Some(file) = open.get(&file_id) {
            return Ok((file.clone(), part));
        }
        if open.len() >= MAX_OPEN_FILES {
            // Whatever is still in the page cache is synced when the file is done.
            open.retain(|_, file| Arc::strong_count(file) > 1);
        }
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&part)
            .map_err(StorageError::io("cannot open", &part))?;
        let entry = self.manifest.files.get(file_id as usize);
        if entry.is_some_and(|entry| entry.size >= direct::WORTH_IT) {
            // Both must not be open at once, or the system uses the slow way.
            drop(file);
            file = match direct::open(&part) {
                Some(faster) => {
                    tracing::debug!(part = %part.display(), "writing below the slow layer");
                    faster
                }
                None => OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&part)
                    .map_err(StorageError::io("cannot open", &part))?,
            };
        }
        let file = Arc::new(file);
        open.insert(file_id, file.clone());
        Ok((file, part))
    }

    /// Notes a written block. Returns the file if that was its last one.
    fn count_block(&self, index: u32, file_id: u32, offset: u64) -> Option<u32> {
        let size = self.manifest.files.get(file_id as usize)?.size;
        let block_size = u64::from(self.plan.block_size());
        let first = index.checked_sub(u32::try_from(offset / block_size).ok()?)?;
        let blocks = u32::try_from(size.div_ceil(block_size)).ok()?;
        let mut guard = lock(&self.written);
        let written = &mut *guard;
        if written.blocks.contains(index) {
            return None;
        }
        let missing = written.missing.entry(file_id).or_insert_with(|| {
            let blocks = first..first + blocks;
            blocks.filter(|i| !written.blocks.contains(*i)).count() as u32
        });
        *missing = missing.saturating_sub(1);
        let done = *missing == 0;
        written.blocks.insert(index);
        done.then_some(file_id)
    }

    /// Pushes one completely written file to the device and closes it, so that
    /// little is left to do when the transfer ends. Blocking.
    pub fn sync_file(&self, file_id: u32) -> Result<(), StorageError> {
        let (file, part) = self.open_part(file_id)?;
        file.sync_data()
            .map_err(StorageError::io("cannot sync", &part))?;
        lock(&self.open).remove(&file_id);
        lock(&self.written).synced.insert(file_id);
        Ok(())
    }

    /// Pushes everything written so far to the device, for a pause or an
    /// orderly stop. Never called while data is arriving. Blocking.
    pub fn sync_open(&self) -> Result<(), StorageError> {
        let files: Vec<(u32, Arc<File>)> = {
            let open = lock(&self.open);
            open.iter().map(|(id, file)| (*id, file.clone())).collect()
        };
        for (file_id, file) in files {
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
        *lock(&self.written) = Written {
            blocks: received.clone(),
            missing: HashMap::new(),
            synced: HashSet::new(),
        };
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
        lock(&self.open).clear();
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
        let synced =
            u32::try_from(file_id).is_ok_and(|id| lock(&self.written).synced.contains(&id));
        if !synced {
            file.sync_data()
                .map_err(StorageError::io("cannot sync", &part))?;
        }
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
        lock(&self.open).clear();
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
    use starlink_protocol::MIN_BLOCK_SIZE;

    fn sample(root: &Path) -> Result<SourceSet, StorageError> {
        let io = |e| StorageError::io("test", root)(e);
        fs::create_dir_all(root.join("tree/deep/empty")).map_err(io)?;
        fs::write(root.join("tree/a.txt"), b"alpha").map_err(|e| StorageError::io("t", root)(e))?;
        fs::write(root.join("tree/deep/zero"), b"").map_err(|e| StorageError::io("t", root)(e))?;
        let big: Vec<u8> = (0..MIN_BLOCK_SIZE + 77).map(|i| (i % 251) as u8).collect();
        fs::write(root.join("tree/big.bin"), big).map_err(|e| StorageError::io("t", root)(e))?;
        SourceSet::scan(&[PayloadSource::Path(root.join("tree"))])
    }

    const SIZE: u32 = MIN_BLOCK_SIZE as u32;

    fn plan(source: &SourceSet) -> Result<Arc<TransferPlan>, StorageError> {
        Ok(Arc::new(TransferPlan::new(source.manifest(), SIZE)?))
    }

    fn copy(
        source: &SourceSet,
        sink: &DiskSink,
        blocks: &[u32],
    ) -> Result<DigestLedger, StorageError> {
        let plan = plan(source)?;
        let mut ledger = DigestLedger::new(plan.total_blocks());
        for index in blocks {
            let mut slab = vec![0; plan.block(*index)?.payload_len as usize];
            source.read_block(&plan, *index, &mut slab)?;
            ledger.record(*index, hash_block(&slab));
            if let Some(file_id) = sink.write_block(*index, &slab)? {
                sink.sync_file(file_id)?;
            }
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
            plan(&source)?,
            dst.path(),
            Allocation::Append,
            |_| Ok(()),
        )?;
        let all: Vec<u32> = (0..plan(&source)?.total_blocks()).collect();
        copy(&source, &sink, &all)?;
        assert_eq!(
            lock(&sink.written).synced.len(),
            1,
            "only big.bin is not bundled"
        );
        sink.sync_open()?;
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
            plan(&source)?,
            dst.path(),
            Allocation::Reserve,
            |_| Ok(()),
        )?;
        let total = plan(&source)?.total_blocks();
        let all: Vec<u32> = (0..total).collect();
        let ledger = copy(&source, &sink, &all)?;
        let mut received = BlockBitSet::new(total);
        all.iter().for_each(|index| {
            received.insert(*index);
        });
        let mut scratch = vec![0; MIN_BLOCK_SIZE];
        sink.audit(&mut received, &ledger, &mut scratch)?;
        assert!(received.is_complete());
        let file = OpenOptions::new()
            .write(true)
            .open(part_path(&dst.path().join("tree/big.bin")))
            .map_err(StorageError::io("t", ""))?;
        write_all_at(&file, &[0xFF], MIN_BLOCK_SIZE as u64 + 3)
            .map_err(StorageError::io("t", ""))?;
        sink.audit(&mut received, &ledger, &mut scratch)?;
        let missing: Vec<u32> = received.iter_missing().collect();
        assert_eq!(missing.len(), 1);
        // Writing only what was lost completes the file again.
        let mut slab = vec![0; plan(&source)?.block(missing[0])?.payload_len as usize];
        source.read_block(&*plan(&source)?, missing[0], &mut slab)?;
        assert!(sink.write_block(missing[0], &slab)?.is_some());
        assert!(sink.write_block(missing[0], &slab)?.is_none());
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
