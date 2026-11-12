//! File operations of the Firecracker driver: sparse-aware copies, the workspace volume,
//! fsync, hashing and ownership. External tools run as argv lists, never through a shell.

use std::ffi::OsStr;
use std::fs::File;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use sha2::{Digest, Sha256};
use tokio::process::Command;

use super::config::FirecrackerConfig;
use crate::driver::DriverError;

/// An I/O error on `path` as a driver error.
#[must_use]
pub fn io_err(path: &Path, e: &std::io::Error) -> DriverError {
    DriverError::new(format!("{}: {e}", path.display()))
}

/// Runs `program args...` to completion; a non-zero exit is an error carrying its stderr.
/// The child is killed if the call is dropped.
pub async fn run(program: &str, args: &[&OsStr]) -> Result<(), DriverError> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| DriverError::new(format!("{program}: {e}")))?;
    if out.status.success() {
        return Ok(());
    }
    Err(DriverError::new(format!(
        "{program}: {}: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr).trim()
    )))
}

/// Copies `src` to `dst` keeping holes (`cp --sparse=always`), sharing extents where the
/// filesystem can (`--reflink=auto`). Copying a mostly empty volume writes only its data.
pub async fn sparse_copy(src: &Path, dst: &Path) -> Result<(), DriverError> {
    let args: [&OsStr; 5] = [
        OsStr::new("--sparse=always"),
        OsStr::new("--reflink=auto"),
        OsStr::new("--"),
        src.as_os_str(),
        dst.as_os_str(),
    ];
    run("cp", &args).await
}

/// Creates an ext4 filesystem of `bytes` in a new sparse file at `path`.
pub async fn create_volume(path: &Path, bytes: u64) -> Result<(), DriverError> {
    make_volume(path, bytes, &[]).await
}

/// [`create_volume`] with the filesystem label `label` (at most 16 bytes, `mkfs.ext4 -L`).
pub async fn create_labelled_volume(
    path: &Path,
    bytes: u64,
    label: &str,
) -> Result<(), DriverError> {
    make_volume(path, bytes, &[OsStr::new("-L"), OsStr::new(label)]).await
}

/// Creates the sparse file at `path` and runs `mkfs.ext4 -F -q <extra...> <path>` on it.
async fn make_volume(path: &Path, bytes: u64, extra: &[&OsStr]) -> Result<(), DriverError> {
    let file = File::create(path).map_err(|e| io_err(path, &e))?;
    file.set_len(bytes).map_err(|e| io_err(path, &e))?;
    drop(file);
    let mut args: Vec<&OsStr> = vec![OsStr::new("-F"), OsStr::new("-q")];
    args.extend_from_slice(extra);
    args.push(path.as_os_str());
    run("mkfs.ext4", &args).await
}

/// `fsync`s each file or directory, off the async runtime.
pub async fn sync(paths: Vec<PathBuf>) -> Result<(), DriverError> {
    tokio::task::spawn_blocking(move || {
        paths.iter().try_for_each(|p| {
            File::open(p)
                .and_then(|f| f.sync_all())
                .map_err(|e| io_err(p, &e))
        })
    })
    .await
    .map_err(|e| DriverError::new(format!("fsync task: {e}")))?
}

/// Writes `data` to `path` and `fsync`s it, off the async runtime.
pub async fn write_synced(path: &Path, data: &[u8]) -> Result<(), DriverError> {
    write_mode(path, data, 0o666).await
}

/// [`write_synced`] for a secret: a new file is created with mode 0600 (an existing file keeps
/// its mode, so write secrets to fresh paths).
pub async fn write_private(path: &Path, data: &[u8]) -> Result<(), DriverError> {
    write_mode(path, data, 0o600).await
}

/// Creates (or truncates) `path` with `mode` (before the umask) on creation, writes `data` and
/// `fsync`s it, off the async runtime.
async fn write_mode(path: &Path, data: &[u8], mode: u32) -> Result<(), DriverError> {
    let (path, data) = (path.to_path_buf(), data.to_vec());
    tokio::task::spawn_blocking(move || {
        let write = || -> std::io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(mode)
                .open(&path)?;
            std::io::Write::write_all(&mut f, &data)?;
            f.sync_all()
        };
        write().map_err(|e| io_err(&path, &e))
    })
    .await
    .map_err(|e| DriverError::new(format!("write task: {e}")))?
}

/// Hex SHA-256 of a small file.
pub fn sha256_file(path: &Path) -> Result<String, DriverError> {
    let data = std::fs::read(path).map_err(|e| io_err(path, &e))?;
    Ok(hex::encode(Sha256::digest(&data)))
}

/// Removes a file or directory tree, off the async runtime (freeing a multi-GB volume or
/// snapshot takes a while, and must not stall the lease renewal polled in the same task); a
/// missing path is fine.
pub async fn remove(path: &Path) -> Result<(), DriverError> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || remove_now(&path))
        .await
        .map_err(|e| DriverError::new(format!("remove task: {e}")))?
}

/// [`remove`], blocking: for synchronous callers (`Drop`) and small files.
pub fn remove_now(path: &Path) -> Result<(), DriverError> {
    let result = match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) => Err(e),
    };
    match result {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(io_err(path, &e)),
        _ => Ok(()),
    }
}

/// Renames `from` to `to`.
pub fn rename(from: &Path, to: &Path) -> Result<(), DriverError> {
    std::fs::rename(from, to).map_err(|e| io_err(from, &e))
}

/// Creates `dir` (and its parents).
pub fn mkdir(dir: &Path) -> Result<(), DriverError> {
    std::fs::create_dir_all(dir).map_err(|e| io_err(dir, &e))
}

/// Hands `path` to the jailer uid/gid when Firecracker runs jailed.
pub fn own(cfg: &FirecrackerConfig, path: &Path) -> Result<(), DriverError> {
    match &cfg.jailer {
        Some(j) => {
            std::os::unix::fs::chown(path, Some(j.uid), Some(j.gid)).map_err(|e| io_err(path, &e))
        }
        None => Ok(()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::io::{Seek, SeekFrom, Write};
    use std::os::unix::fs::MetadataExt;

    use super::*;

    /// A 64 MiB file with 4 KiB of data at its start and end, holes in between.
    pub(crate) fn sparse_file(path: &Path) {
        let mut f = File::create(path).unwrap();
        f.set_len(64 << 20).unwrap();
        f.write_all(&[7u8; 4096]).unwrap();
        f.seek(SeekFrom::Start((64 << 20) - 4096)).unwrap();
        f.write_all(&[9u8; 4096]).unwrap();
        f.sync_all().unwrap();
    }

    /// Allocated 512-byte blocks of `path`.
    pub(crate) fn blocks(path: &Path) -> u64 {
        std::fs::metadata(path).unwrap().blocks()
    }

    #[tokio::test]
    async fn sparse_copies_stay_sparse() {
        let dir = tempfile::tempdir().unwrap();
        let (src, dst) = (dir.path().join("src"), dir.path().join("dst"));
        sparse_file(&src);
        assert!(blocks(&src) < (1 << 20) / 512, "the source is not sparse");
        sparse_copy(&src, &dst).await.unwrap();
        assert_eq!(std::fs::read(&src).unwrap(), std::fs::read(&dst).unwrap());
        assert!(blocks(&dst) <= blocks(&src), "{} blocks", blocks(&dst));
    }

    #[tokio::test]
    async fn a_new_volume_is_a_sparse_ext4_filesystem() {
        let dir = tempfile::tempdir().unwrap();
        let vol = dir.path().join("workspace.ext4");
        create_volume(&vol, 64 << 20).await.unwrap();
        assert_eq!(std::fs::metadata(&vol).unwrap().len(), 64 << 20);
        assert!(blocks(&vol) * 512 < 32 << 20, "{} blocks", blocks(&vol));
        let mut magic = [0u8; 2];
        let mut f = File::open(&vol).unwrap();
        f.seek(SeekFrom::Start(1024 + 0x38)).unwrap();
        std::io::Read::read_exact(&mut f, &mut magic).unwrap();
        assert_eq!(u16::from_le_bytes(magic), 0xEF53, "no ext superblock");
    }

    #[tokio::test]
    async fn failing_commands_report_their_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let err = sparse_copy(&missing, &dir.path().join("x"))
            .await
            .unwrap_err();
        assert!(err.message().starts_with("cp: "), "{err}");
        assert!(err.message().contains("missing"), "{err}");
    }

    #[tokio::test]
    async fn remove_takes_files_and_trees_and_ignores_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("a/b");
        mkdir(&tree).unwrap();
        write_synced(&tree.join("f"), b"x").await.unwrap();
        remove(&dir.path().join("a")).await.unwrap();
        assert!(!dir.path().join("a").exists());
        remove(&dir.path().join("a")).await.unwrap();
        remove_now(&dir.path().join("a")).unwrap();
        let f = dir.path().join("f");
        write_synced(&f, b"abc").await.unwrap();
        assert_eq!(
            sha256_file(&f).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        remove(&f).await.unwrap();
        assert!(!f.exists());
    }
}
