use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use starlink_protocol::Manifest;

use crate::StorageError;

/// Suffix of files that are still being received.
pub const PART_SUFFIX: &str = ".starlink.part";

const RESERVED_NAMES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];

/// Splits a peer-supplied relative path into safe components.
///
/// Rejected outright: absolute paths, drive prefixes, `..`, NUL and backslashes.
/// Names that only Windows cannot store are rewritten when running on Windows.
pub fn sanitize_relative(path: &str) -> Result<Vec<String>, StorageError> {
    sanitize_for(path, cfg!(windows))
}

fn sanitize_for(path: &str, windows: bool) -> Result<Vec<String>, StorageError> {
    let unsafe_path = || StorageError::UnsafePath(path.to_owned());
    let bytes = path.as_bytes();
    let has_drive = bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic();
    if path.is_empty() || path.starts_with('/') || has_drive || path.contains(['\\', '\0']) {
        return Err(unsafe_path());
    }
    path.split('/')
        .map(|component| match component {
            "" | "." | ".." => Err(unsafe_path()),
            name if windows => Ok(windows_safe(name)),
            name => Ok(name.to_owned()),
        })
        .collect()
}

fn windows_safe(name: &str) -> String {
    let mut safe: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = safe.trim_end_matches(['.', ' ']).len();
    if trimmed < safe.len() {
        safe.truncate(trimmed);
        safe.push('_');
    }
    let stem = safe.split('.').next().unwrap_or_default().trim_end();
    let numbered = stem.len() == 4
        && stem.is_char_boundary(3)
        && matches!(stem[..3].to_ascii_uppercase().as_str(), "COM" | "LPT")
        && stem.as_bytes()[3].is_ascii_digit();
    if numbered
        || RESERVED_NAMES
            .iter()
            .any(|name| stem.eq_ignore_ascii_case(name))
    {
        safe.insert(0, '_');
    }
    safe
}

/// Adds the in-progress suffix to a final path.
pub fn part_path(target: &Path) -> PathBuf {
    let mut name = target.as_os_str().to_owned();
    name.push(PART_SUFFIX);
    PathBuf::from(name)
}

/// `video.mp4` → `video (1).mp4`.
pub fn numbered_name(name: &str, attempt: u32) -> String {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("{stem} ({attempt}).{extension}"),
        _ => format!("{name} ({attempt})"),
    }
}

fn occupied(path: &Path) -> bool {
    path.symlink_metadata().is_ok() || part_path(path).symlink_metadata().is_ok()
}

/// First free variation of `target`, which itself may be free.
pub fn free_variation(target: &Path) -> PathBuf {
    if !occupied(target) {
        return target.to_owned();
    }
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut attempt = 1;
    loop {
        let candidate = target.with_file_name(numbered_name(&name, attempt));
        if !occupied(&candidate) {
            return candidate;
        }
        attempt += 1;
    }
}

/// Final relative paths for every manifest file plus empty directories.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Placement {
    pub files: Vec<String>,
    pub empty_dirs: Vec<String>,
}

/// Maps manifest paths to free locations below `out_dir`. Existing files and
/// folders are never merged into or overwritten: the top-level name is numbered.
pub(crate) fn place(manifest: &Manifest, out_dir: &Path) -> Result<Placement, StorageError> {
    let mut placer = Placer {
        out_dir,
        roots: HashMap::new(),
        taken: HashSet::new(),
    };
    let mut placement = Placement::default();
    for file in &manifest.files {
        let components = sanitize_relative(&file.path)?;
        placement.files.push(placer.file(components));
    }
    for dir in &manifest.empty_dirs {
        let mut components = sanitize_relative(dir)?;
        placer.map_root(&mut components);
        placement.empty_dirs.push(components.join("/"));
    }
    Ok(placement)
}

struct Placer<'a> {
    out_dir: &'a Path,
    roots: HashMap<String, String>,
    taken: HashSet<String>,
}

impl Placer<'_> {
    fn key(path: &str) -> String {
        if cfg!(any(windows, target_os = "macos", target_os = "ios")) {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    }

    /// Reserves a free name at the top level of the output directory.
    fn reserve_root(&mut self, name: &str) -> String {
        let mut candidate = name.to_owned();
        let mut attempt = 0;
        while self.taken.contains(&Self::key(&candidate))
            || occupied(&self.out_dir.join(&candidate))
        {
            attempt += 1;
            candidate = numbered_name(name, attempt);
        }
        self.taken.insert(Self::key(&candidate));
        candidate
    }

    fn map_root(&mut self, components: &mut [String]) {
        let Some(root) = components.first_mut() else {
            return;
        };
        if let Some(mapped) = self.roots.get(root) {
            mapped.clone_into(root);
        } else {
            let mapped = self.reserve_root(root);
            self.roots
                .insert(std::mem::replace(root, mapped.clone()), mapped);
        }
    }

    fn file(&mut self, mut components: Vec<String>) -> String {
        if let [name] = components.as_slice() {
            return self.reserve_root(name);
        }
        self.map_root(&mut components);
        let name = components.pop().unwrap_or_default();
        let parent = components.join("/");
        let mut candidate = format!("{parent}/{name}");
        let mut attempt = 0;
        while !self.taken.insert(Self::key(&candidate)) {
            attempt += 1;
            candidate = format!("{parent}/{}", numbered_name(&name, attempt));
        }
        candidate
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use starlink_protocol::FileEntry;

    #[test]
    fn traversal_is_rejected() {
        for path in [
            "../a",
            "a/../b",
            "/etc/passwd",
            "C:/x",
            "c:x",
            "a\\b",
            "..",
            "",
            "a//b",
            "./a",
            "a\0b",
            "a/",
        ] {
            assert!(sanitize_for(path, false).is_err(), "{path:?}");
            assert!(sanitize_for(path, true).is_err(), "{path:?}");
        }
        assert!(sanitize_for("a/..b/c...d", false).is_ok());
    }

    #[test]
    fn windows_names_are_rewritten() -> Result<(), StorageError> {
        let clean = |path| sanitize_for(path, true).map(|parts| parts.join("/"));
        assert_eq!(clean("con.txt")?, "_con.txt");
        assert_eq!(clean("dir/COM1")?, "dir/_COM1");
        assert_eq!(clean("x/file:stream")?, "x/file_stream");
        assert_eq!(clean("trailing. ")?, "trailing_");
        assert_eq!(clean("condor.txt")?, "condor.txt");
        assert!(sanitize_for("a:b", false).is_err());
        assert_eq!(sanitize_for("ab:c", false)?, ["ab:c"]);
        Ok(())
    }

    #[test]
    fn collisions_are_numbered() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        std::fs::write(dir.path().join("video.mp4"), b"old")?;
        std::fs::create_dir(dir.path().join("photos"))?;
        let entry = |path: &str| FileEntry {
            path: path.into(),
            size: 0,
            modified_ms: 0,
        };
        let manifest = Manifest {
            content: Default::default(),
            files: ["video.mp4", "video.mp4", "photos/a", "photos/b", "photos/a"]
                .map(entry)
                .into(),
            empty_dirs: vec!["photos/empty".into()],
        };
        let placement = place(&manifest, dir.path()).map_err(std::io::Error::other)?;
        assert_eq!(
            placement.files,
            [
                "video (1).mp4",
                "video (2).mp4",
                "photos (1)/a",
                "photos (1)/b",
                "photos (1)/a (1)"
            ]
        );
        assert_eq!(placement.empty_dirs, ["photos (1)/empty"]);
        assert_eq!(numbered_name(".bashrc", 1), ".bashrc (1)");
        Ok(())
    }
}
