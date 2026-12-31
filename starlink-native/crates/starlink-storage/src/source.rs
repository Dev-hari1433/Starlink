use std::{
    fs::{self, File, Metadata},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::UNIX_EPOCH,
};

use bytes::Bytes;
use starlink_protocol::{
    BlockLayout, ContentKind, Digest, FileEntry, Manifest, TransferPlan,
    plan::{BundleEncodeError, encode_bundle},
};

use crate::{StorageError, sink::read_exact_at};

/// Open source handles kept for sequential reads.
const HANDLE_CACHE: usize = 4;

/// Something the user asked to send.
#[derive(Debug, Clone)]
pub enum PayloadSource {
    /// A file or a folder, sent recursively.
    Path(PathBuf),
    /// Bytes that only exist in memory, such as clipboard text or a screenshot.
    Memory { name: String, data: Bytes },
}

#[derive(Debug)]
enum FileSource {
    Disk(PathBuf),
    Memory(Bytes),
}

/// Resolved, immutable view of everything in one outgoing transfer.
#[derive(Debug)]
pub struct SourceSet {
    manifest: Arc<Manifest>,
    plan: Arc<TransferPlan>,
    sources: Vec<FileSource>,
    handles: Mutex<Vec<(u32, Arc<File>)>>,
}

impl SourceSet {
    /// Walks the given sources and builds the manifest. Symbolic links inside
    /// folders are not followed.
    pub fn scan(inputs: &[PayloadSource]) -> Result<Self, StorageError> {
        let mut scan = Scan::default();
        for input in inputs {
            match input {
                PayloadSource::Memory { name, data } => {
                    scan.manifest.files.push(FileEntry {
                        path: name.clone(),
                        size: data.len() as u64,
                        modified_ms: 0,
                    });
                    scan.sources.push(FileSource::Memory(data.clone()));
                }
                PayloadSource::Path(path) => {
                    let path = path
                        .canonicalize()
                        .map_err(StorageError::io("cannot open", path))?;
                    let name = path.file_name().map_or_else(
                        || "files".to_owned(),
                        |name| name.to_string_lossy().into_owned(),
                    );
                    let meta =
                        fs::metadata(&path).map_err(StorageError::io("cannot read", &path))?;
                    scan.add(&path, name, &meta)?;
                }
            }
        }
        if scan.manifest.files.is_empty() && scan.manifest.empty_dirs.is_empty() {
            return Err(StorageError::NothingToSend);
        }
        if inputs
            .iter()
            .all(|input| matches!(input, PayloadSource::Memory { .. }))
        {
            scan.manifest.content = ContentKind::Clipboard;
        }
        let plan = TransferPlan::new(&scan.manifest)?;
        Ok(Self {
            manifest: Arc::new(scan.manifest),
            plan: Arc::new(plan),
            sources: scan.sources,
            handles: Mutex::new(Vec::new()),
        })
    }

    pub fn manifest(&self) -> &Arc<Manifest> {
        &self.manifest
    }

    pub fn plan(&self) -> &Arc<TransferPlan> {
        &self.plan
    }

    /// Identifies this content for resuming: names, sizes and times of files, and
    /// the actual bytes of in-memory items, which have no modification time.
    pub fn fingerprint(&self) -> Result<Digest, StorageError> {
        let mut hasher = blake3::Hasher::new_derive_key("starlink source fingerprint v1");
        hasher.update(&self.manifest.fingerprint()?);
        for source in &self.sources {
            if let FileSource::Memory(data) = source {
                hasher.update_rayon(data);
            }
        }
        Ok(*hasher.finalize().as_bytes())
    }

    /// Fills `out` with the payload of one block. Blocking.
    pub fn read_block(&self, index: u32, out: &mut [u8]) -> Result<(), StorageError> {
        let block = self.plan.block(index)?;
        match &block.layout {
            BlockLayout::File { file_id, offset } => self.read_range(*file_id, *offset, out),
            BlockLayout::Bundle { file_ids } => {
                encode_bundle(&self.manifest, file_ids, out, |file_id, body| {
                    self.read_range(file_id, 0, body)
                })
                .map_err(|error| match error {
                    BundleEncodeError::Fill(error) => error,
                    BundleEncodeError::Layout => StorageError::CorruptBlock(index),
                })
            }
        }
    }

    /// Confirms that no source file was modified since the scan. Blocking.
    pub fn verify_unchanged(&self) -> Result<(), StorageError> {
        for (entry, source) in self.manifest.files.iter().zip(&self.sources) {
            if let FileSource::Disk(path) = source {
                let meta = fs::metadata(path).map_err(StorageError::io("cannot read", path))?;
                check_unchanged(entry, &meta, path)?;
            }
        }
        Ok(())
    }

    fn read_range(&self, file_id: u32, offset: u64, out: &mut [u8]) -> Result<(), StorageError> {
        let (Some(source), Some(entry)) = (
            self.sources.get(file_id as usize),
            self.manifest.files.get(file_id as usize),
        ) else {
            return Err(StorageError::NothingToSend);
        };
        match source {
            FileSource::Memory(data) => {
                let start = offset as usize;
                let range = data
                    .get(start..start.saturating_add(out.len()))
                    .ok_or(StorageError::NothingToSend)?;
                out.copy_from_slice(range);
                Ok(())
            }
            FileSource::Disk(path) => {
                let file = self.open(file_id, entry, path)?;
                read_exact_at(&file, out, offset).map_err(|error| {
                    if error.kind() == std::io::ErrorKind::UnexpectedEof {
                        StorageError::SourceChanged(path.clone())
                    } else {
                        StorageError::io("cannot read", path)(error)
                    }
                })
            }
        }
    }

    fn open(
        &self,
        file_id: u32,
        entry: &FileEntry,
        path: &Path,
    ) -> Result<Arc<File>, StorageError> {
        let mut handles = self.handles.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, file)) = handles.iter().find(|(id, _)| *id == file_id) {
            return Ok(file.clone());
        }
        let file = File::open(path).map_err(StorageError::io("cannot open", path))?;
        let meta = file
            .metadata()
            .map_err(StorageError::io("cannot read", path))?;
        check_unchanged(entry, &meta, path)?;
        let file = Arc::new(file);
        if handles.len() >= HANDLE_CACHE {
            handles.remove(0);
        }
        handles.push((file_id, file.clone()));
        Ok(file)
    }
}

fn check_unchanged(entry: &FileEntry, meta: &Metadata, path: &Path) -> Result<(), StorageError> {
    if meta.len() == entry.size && modified_ms(meta) == entry.modified_ms {
        Ok(())
    } else {
        Err(StorageError::SourceChanged(path.to_owned()))
    }
}

fn modified_ms(meta: &Metadata) -> i64 {
    match meta.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(after) => i64::try_from(after.as_millis()).unwrap_or(i64::MAX),
            Err(before) => i64::try_from(before.duration().as_millis()).map_or(i64::MIN, |ms| -ms),
        },
        Err(_) => 0,
    }
}

#[derive(Default)]
struct Scan {
    manifest: Manifest,
    sources: Vec<FileSource>,
}

impl Scan {
    fn add(&mut self, path: &Path, relative: String, meta: &Metadata) -> Result<(), StorageError> {
        let mut stack = vec![(path.to_owned(), relative, meta.is_dir(), Some(meta.clone()))];
        while let Some((path, relative, is_dir, meta)) = stack.pop() {
            if !is_dir {
                let meta = match meta {
                    Some(meta) => meta,
                    None => fs::metadata(&path).map_err(StorageError::io("cannot read", &path))?,
                };
                self.manifest.files.push(FileEntry {
                    path: relative,
                    size: meta.len(),
                    modified_ms: modified_ms(&meta),
                });
                self.sources.push(FileSource::Disk(path));
                continue;
            }
            let mut children = Vec::new();
            for child in fs::read_dir(&path).map_err(StorageError::io("cannot list", &path))? {
                let child = child.map_err(StorageError::io("cannot list", &path))?;
                let kind = child
                    .file_type()
                    .map_err(StorageError::io("cannot read", child.path()))?;
                if kind.is_dir() || kind.is_file() {
                    let name = child.file_name().to_string_lossy().into_owned();
                    children.push((
                        child.path(),
                        format!("{relative}/{name}"),
                        kind.is_dir(),
                        None,
                    ));
                } else {
                    tracing::debug!(path = %child.path().display(), "skipping link or special file");
                }
            }
            if children.is_empty() {
                self.manifest.empty_dirs.push(relative);
                continue;
            }
            // Reverse order, because the stack pops from the end.
            children.sort_by(|a, b| b.1.cmp(&a.1));
            stack.append(&mut children);
        }
        Ok(())
    }
}
