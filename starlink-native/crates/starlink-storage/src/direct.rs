//! Android puts a slow layer in front of shared storage: every write through a
//! path passes an extra process. Its media store can hand out a file that is
//! already open below that layer. Only the app can ask for it.

use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
    sync::OnceLock,
    time::Instant,
};

use crate::StorageError;

/// Opens an existing file for writing in a faster way than its path does.
pub type DirectOpener = fn(&Path) -> Option<File>;

static OPENER: OnceLock<DirectOpener> = OnceLock::new();

/// Asking takes a few milliseconds, which small files are not worth.
pub(crate) const WORTH_IT: u64 = 8 * 1024 * 1024;

/// Call it once, before the first transfer.
pub fn set_direct_opener(opener: DirectOpener) {
    let _ = OPENER.set(opener);
}

/// `None` where there is no faster way.
pub(crate) fn open(path: &Path) -> Option<File> {
    let usual = fs::metadata(path).ok()?;
    let file = OPENER.get()?(path)?;
    // Whatever was opened, it must be this file.
    let found = file.metadata().ok()?;
    (found.is_file() && found.len() == usual.len()).then_some(file)
}

/// Speed of writing one large file, in MB/s, including the final flush.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WriteSpeed {
    /// Through the path.
    pub usual: f64,
    /// Below the slow layer, if there is one.
    pub direct: Option<f64>,
}

/// Writes `mebibytes` of data into `dir`, twice at most, and removes it again.
/// Blocking.
pub fn measure(dir: &Path, mebibytes: u32) -> Result<WriteSpeed, StorageError> {
    fs::create_dir_all(dir).map_err(StorageError::io("cannot create", dir))?;
    let chunk = vec![0xA5u8; 1024 * 1024];
    let run = |direct: bool| -> Result<Option<f64>, StorageError> {
        let path = dir.join(format!("speed-{}-{direct}.part", std::process::id()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&path)
                .map_err(StorageError::io("cannot create", &path))?;
            if direct {
                drop(file);
                match open(&path) {
                    Some(faster) => file = faster,
                    None => return Ok(None),
                }
            }
            let started = Instant::now();
            for _ in 0..mebibytes {
                file.write_all(&chunk)
                    .map_err(StorageError::io("cannot write", &path))?;
            }
            file.sync_data()
                .map_err(StorageError::io("cannot sync", &path))?;
            let seconds = started.elapsed().as_secs_f64().max(1e-6);
            Ok(Some(f64::from(mebibytes) * 1.048_576 / seconds))
        })();
        let _ = fs::remove_file(&path);
        result
    };
    let direct = run(true)?;
    Ok(WriteSpeed {
        usual: run(false)?.unwrap_or_default(),
        direct,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_opened_directly_is_checked_and_measured() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("file");
        fs::write(&path, b"12")?;
        // What Android does for a path it knows; another file is refused.
        set_direct_opener(|path| {
            let other = path.with_file_name("other");
            let path = if other.exists() { &other } else { path };
            OpenOptions::new().read(true).write(true).open(path).ok()
        });
        assert!(open(&path).is_some());
        let speed = measure(dir.path(), 2)?;
        assert!(speed.usual > 0.0 && speed.direct.is_some_and(|speed| speed > 0.0));
        fs::write(dir.path().join("other"), b"1")?;
        assert!(open(&path).is_none());
        fs::remove_file(dir.path().join("other"))?;
        assert_eq!(fs::read_dir(dir.path())?.count(), 1, "nothing is left");
        Ok(())
    }
}
