//! File system behavior that differs between operating systems.

use std::{
    fs::{self, File, OpenOptions},
    io,
    path::Path,
    time::Duration,
};

const RETRIES: u32 = 8;
const FIRST_DELAY: Duration = Duration::from_millis(25);
const MAX_DELAY: Duration = Duration::from_millis(400);

/// Another process (virus scanner, search indexer, sync client) has the file
/// open for a moment.
#[cfg(windows)]
pub(crate) fn is_transient_lock(error: &io::Error) -> bool {
    // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
    matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

/// Unix lets files be renamed and deleted while they are open.
#[cfg(not(windows))]
pub(crate) fn is_transient_lock(_error: &io::Error) -> bool {
    false
}

/// Repeats `operation` while it fails with a transient error: up to 8 retries,
/// waiting 25 ms at first and 400 ms at most. Blocking.
pub(crate) fn retry_while<T>(
    is_transient: impl Fn(&io::Error) -> bool,
    mut operation: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    let mut delay = FIRST_DELAY;
    for _ in 0..RETRIES {
        match operation() {
            Err(error) if is_transient(&error) => {
                tracing::debug!(%error, "file is locked, trying again");
                std::thread::sleep(delay);
                delay = (delay * 2).min(MAX_DELAY);
            }
            result => return result,
        }
    }
    operation()
}

/// Gives a new part file its final length without writing to it.
///
/// Writing at a high offset of a normal NTFS file makes Windows zero everything
/// before it, which stalls parallel lanes for seconds. Sparse files skip that.
#[cfg(windows)]
pub(crate) fn preallocate(file: &File, len: u64) -> io::Result<()> {
    if let Err(error) = set_sparse(file, true) {
        // FAT and some network drives; slower, but correct.
        tracing::debug!(%error, "sparse files are not supported here");
    }
    file.set_len(len)
}

/// Reserves real blocks where the filesystem can; otherwise a sparse length.
#[cfg(not(windows))]
pub(crate) fn preallocate(file: &File, len: u64) -> io::Result<()> {
    use fs4::FileExt;
    file.allocate(len).or_else(|_| file.set_len(len))
}

/// Turns a completely written part file back into an ordinary file.
#[cfg(windows)]
pub(crate) fn clear_sparse(file: &File) {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x200;
    let is_sparse = file
        .metadata()
        .is_ok_and(|meta| meta.file_attributes() & FILE_ATTRIBUTE_SPARSE_FILE != 0);
    if is_sparse && let Err(error) = set_sparse(file, false) {
        // The content is complete either way.
        tracing::debug!(%error, "cannot clear the sparse attribute");
    }
}

#[cfg(not(windows))]
pub(crate) fn clear_sparse(_file: &File) {}

#[cfg(windows)]
#[allow(unsafe_code)]
fn set_sparse(file: &File, sparse: bool) -> io::Result<()> {
    use std::{os::windows::io::AsRawHandle, ptr};
    use windows_sys::Win32::System::{IO::DeviceIoControl, Ioctl::FSCTL_SET_SPARSE};

    // FILE_SET_SPARSE_BUFFER is a single BOOLEAN.
    let input = [u8::from(sparse)];
    let mut returned = 0u32;
    // SAFETY: the handle is open for the whole call, `input` and `returned`
    // outlive it, and the missing output buffer and OVERLAPPED are allowed for a
    // synchronous handle.
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle(),
            FSCTL_SET_SPARSE,
            input.as_ptr().cast(),
            1,
            ptr::null_mut(),
            0,
            &mut returned,
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Bytes a user may still write to the file system that holds `dir`.
pub fn free_space(dir: &Path) -> io::Result<u64> {
    fs4::available_space(dir)
}

/// Creates a small temporary file in `dir` to find out whether part files can be
/// reserved there without being filled with zeros. Blocking.
pub fn supports_sparse(dir: &Path) -> io::Result<bool> {
    const LEN: u64 = 8 * 1024 * 1024;
    let path = dir.join(format!(".starlink-probe-{}", std::process::id()));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)?;
    let result = probe_sparse(&file, LEN);
    drop(file);
    retry_while(is_transient_lock, || fs::remove_file(&path))?;
    result
}

#[cfg(windows)]
fn probe_sparse(file: &File, len: u64) -> io::Result<bool> {
    let sparse = set_sparse(file, true).is_ok();
    file.set_len(len)?;
    Ok(sparse)
}

#[cfg(not(windows))]
fn probe_sparse(file: &File, len: u64) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    file.set_len(len)?;
    Ok(file.metadata()?.blocks() * 512 < len)
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn locked() -> io::Error {
        io::ErrorKind::PermissionDenied.into()
    }

    fn is_locked(error: &io::Error) -> bool {
        error.kind() == io::ErrorKind::PermissionDenied
    }

    #[test]
    fn transient_locks_are_waited_out() -> io::Result<()> {
        let mut calls = 0;
        let started = Instant::now();
        retry_while(is_locked, || {
            calls += 1;
            if calls < 4 { Err(locked()) } else { Ok(()) }
        })?;
        assert_eq!(calls, 4);
        assert!(started.elapsed() >= Duration::from_millis(25 + 50 + 100));
        Ok(())
    }

    #[test]
    fn retries_are_bounded_and_other_errors_are_final() {
        let mut calls = 0;
        let result: io::Result<()> = retry_while(is_locked, || {
            calls += 1;
            Err(locked())
        });
        assert!(result.is_err());
        assert_eq!(calls, 9, "one attempt and eight retries");
        let mut calls = 0;
        let result: io::Result<()> = retry_while(is_locked, || {
            calls += 1;
            Err(io::ErrorKind::NotFound.into())
        });
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }

    #[test]
    fn preallocated_file_has_its_length_and_reads_zero() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("a.part");
        let file = File::create(&path)?;
        preallocate(&file, 9 * 1024 * 1024)?;
        clear_sparse(&file);
        drop(file);
        assert_eq!(fs::metadata(&path)?.len(), 9 * 1024 * 1024);
        supports_sparse(dir.path())?;
        assert_eq!(fs::read_dir(dir.path())?.count(), 1, "probe is removed");
        Ok(())
    }

    /// A scanner without FILE_SHARE_DELETE blocks the rename until it closes.
    #[cfg(windows)]
    #[test]
    fn rename_survives_a_virus_scanner() -> io::Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir()?;
        let (from, to) = (dir.path().join("a.part"), dir.path().join("a"));
        fs::write(&from, b"data")?;
        let scanner = OpenOptions::new().read(true).share_mode(1).open(&from)?;
        assert!(fs::rename(&from, &to).is_err_and(|error| is_transient_lock(&error)));
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            drop(scanner);
        });
        retry_while(is_transient_lock, || fs::rename(&from, &to))?;
        assert!(release.join().is_ok());
        assert_eq!(fs::read(&to)?, b"data");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn part_files_are_sparse_on_ntfs() -> io::Result<()> {
        use std::os::windows::fs::MetadataExt;
        let dir = tempfile::tempdir()?;
        let file = File::create(dir.path().join("a.part"))?;
        preallocate(&file, 1 << 30)?;
        assert_ne!(file.metadata()?.file_attributes() & 0x200, 0);
        file.set_len(0)?;
        clear_sparse(&file);
        assert_eq!(file.metadata()?.file_attributes() & 0x200, 0);
        Ok(())
    }
}
