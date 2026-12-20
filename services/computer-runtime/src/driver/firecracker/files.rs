use std::fs::File;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::config::FirecrackerConfig;
use crate::driver::host_tools::HostTools;
use crate::driver::DriverError;

#[must_use]
pub fn io_err(path: &Path, e: &std::io::Error) -> DriverError {
    DriverError::new(format!("{}: {e}", path.display()))
}

pub async fn create_volume(
    tools: &dyn HostTools,
    path: &Path,
    bytes: u64,
) -> Result<(), DriverError> {
    make_volume(tools, path, bytes, None).await
}

pub async fn create_labelled_volume(
    tools: &dyn HostTools,
    path: &Path,
    bytes: u64,
    label: &str,
) -> Result<(), DriverError> {
    make_volume(tools, path, bytes, Some(label)).await
}

async fn make_volume(
    tools: &dyn HostTools,
    path: &Path,
    bytes: u64,
    label: Option<&str>,
) -> Result<(), DriverError> {
    let file = File::create(path).map_err(|e| io_err(path, &e))?;
    file.set_len(bytes).map_err(|e| io_err(path, &e))?;
    drop(file);
    tools.make_ext4(path, label).await
}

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

pub async fn write_synced(path: &Path, data: &[u8]) -> Result<(), DriverError> {
    write_mode(path, data, 0o666).await
}

pub async fn write_private(path: &Path, data: &[u8]) -> Result<(), DriverError> {
    write_mode(path, data, 0o600).await
}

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

pub fn sha256_file(path: &Path) -> Result<String, DriverError> {
    let data = std::fs::read(path).map_err(|e| io_err(path, &e))?;
    Ok(hex::encode(Sha256::digest(&data)))
}

pub async fn remove(path: &Path) -> Result<(), DriverError> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || remove_now(&path))
        .await
        .map_err(|e| DriverError::new(format!("remove task: {e}")))?
}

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

pub fn rename(from: &Path, to: &Path) -> Result<(), DriverError> {
    std::fs::rename(from, to).map_err(|e| io_err(from, &e))
}

pub fn mkdir(dir: &Path) -> Result<(), DriverError> {
    std::fs::create_dir_all(dir).map_err(|e| io_err(dir, &e))
}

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
    use crate::driver::host_tools::LinuxHostTools;

    pub(crate) fn sparse_file(path: &Path) {
        let mut f = File::create(path).unwrap();
        f.set_len(64 << 20).unwrap();
        f.write_all(&[7u8; 4096]).unwrap();
        f.seek(SeekFrom::Start((64 << 20) - 4096)).unwrap();
        f.write_all(&[9u8; 4096]).unwrap();
        f.sync_all().unwrap();
    }

    pub(crate) fn blocks(path: &Path) -> u64 {
        std::fs::metadata(path).unwrap().blocks()
    }

    #[tokio::test]
    async fn a_new_volume_is_a_sparse_ext4_filesystem() {
        let dir = tempfile::tempdir().unwrap();
        let vol = dir.path().join("workspace.ext4");
        create_volume(&LinuxHostTools, &vol, 64 << 20)
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(&vol).unwrap().len(), 64 << 20);
        assert!(blocks(&vol) * 512 < 32 << 20, "{} blocks", blocks(&vol));
        let mut magic = [0u8; 2];
        let mut f = File::open(&vol).unwrap();
        f.seek(SeekFrom::Start(1024 + 0x38)).unwrap();
        std::io::Read::read_exact(&mut f, &mut magic).unwrap();
        assert_eq!(u16::from_le_bytes(magic), 0xEF53, "no ext superblock");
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
