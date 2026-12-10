//! The host tools seam: the programs the shared driver runs on the host to build and check disk
//! images, behind one trait so that the shared code names no binary.
//!
//! [`HostTools`] is the five operations the driver needs: a sparse (reflinking) file copy, a new
//! ext4 filesystem (empty, or packed from a directory), a filesystem check and an offline grow.
//! [`LinuxHostTools`] runs the Linux binaries (`cp`, `mkfs.ext4`, `e2fsck`, `resize2fs`) as argv
//! lists, never through a shell, and kills the child if the call is dropped. A launcher for
//! another system supplies its own implementation; tests use a recording fake.
//!
//! Deciding what a result means (which `e2fsck` exit codes are clean, what a failed grow leaves
//! behind) stays with the caller. Creating the sparse file `mkfs` fills, `fsync`, rename and the
//! ext4 superblock reads are plain file operations and are not part of this seam.

use std::ffi::OsStr;
use std::fmt::Debug;
use std::path::Path;
use std::process::Stdio;

use async_trait::async_trait;
use tokio::process::Command;

use super::DriverError;

/// How a filesystem check ended and what it printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckRun {
    /// The exit code, or `None` when the tool was killed by a signal.
    pub code: Option<i32>,
    /// How it ended, for messages (`exit status: 4`, `signal: 9 (SIGKILL)`).
    pub status: String,
    /// What it wrote to standard output. It can name files inside the image: never log it.
    pub stdout: String,
}

/// The host programs that build and check disk images.
#[async_trait]
pub trait HostTools: Send + Sync + Debug + 'static {
    /// Copies the file `src` to `dst`, keeping holes and sharing extents where the filesystem
    /// can, so copying a mostly empty image writes only its data.
    async fn copy_sparse(&self, src: &Path, dst: &Path) -> Result<(), DriverError>;

    /// Makes an ext4 filesystem, labelled `label` (at most 16 bytes) when given, in the file
    /// `image`, which already has its final size.
    async fn make_ext4(&self, image: &Path, label: Option<&str>) -> Result<(), DriverError>;

    /// Makes an ext4 filesystem without a journal in the file `image` (already at its final
    /// size), owned by uid 0 and filled with the contents of the directory `dir`.
    async fn make_ext4_from_dir(&self, image: &Path, dir: &Path) -> Result<(), DriverError>;

    /// Checks the ext4 filesystem in `image` and repairs what is safe to repair. `Err` means the
    /// tool could not run; what its exit code says is the caller's to read.
    async fn check_ext4(&self, image: &Path) -> std::io::Result<CheckRun>;

    /// Makes the ext4 filesystem in `image` fill its file, offline.
    async fn grow_ext4(&self, image: &Path) -> Result<(), DriverError>;
}

/// [`HostTools`] over the Linux binaries on the host's `PATH`.
#[derive(Debug, Clone, Copy, Default)]
pub struct LinuxHostTools;

#[async_trait]
impl HostTools for LinuxHostTools {
    /// `cp --sparse=always --reflink=auto -- src dst`.
    async fn copy_sparse(&self, src: &Path, dst: &Path) -> Result<(), DriverError> {
        let args: [&OsStr; 5] = [
            OsStr::new("--sparse=always"),
            OsStr::new("--reflink=auto"),
            OsStr::new("--"),
            src.as_os_str(),
            dst.as_os_str(),
        ];
        run("cp", &args).await
    }

    /// `mkfs.ext4 -F -q [-L label] image`.
    async fn make_ext4(&self, image: &Path, label: Option<&str>) -> Result<(), DriverError> {
        let mut args: Vec<&OsStr> = vec![OsStr::new("-F"), OsStr::new("-q")];
        if let Some(label) = label {
            args.extend([OsStr::new("-L"), OsStr::new(label)]);
        }
        args.push(image.as_os_str());
        run("mkfs.ext4", &args).await
    }

    /// `mkfs.ext4 -F -q -O ^has_journal -E root_owner=0:0 -d dir image`.
    async fn make_ext4_from_dir(&self, image: &Path, dir: &Path) -> Result<(), DriverError> {
        let args: [&OsStr; 9] = [
            OsStr::new("-F"),
            OsStr::new("-q"),
            OsStr::new("-O"),
            OsStr::new("^has_journal"),
            OsStr::new("-E"),
            OsStr::new("root_owner=0:0"),
            OsStr::new("-d"),
            dir.as_os_str(),
            image.as_os_str(),
        ];
        run("mkfs.ext4", &args).await
    }

    /// `e2fsck -f -p image`.
    async fn check_ext4(&self, image: &Path) -> std::io::Result<CheckRun> {
        let out = Command::new("e2fsck")
            .args(["-f", "-p"])
            .arg(image)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await?;
        Ok(CheckRun {
            code: out.status.code(),
            status: out.status.to_string(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        })
    }

    /// `resize2fs image`.
    async fn grow_ext4(&self, image: &Path) -> Result<(), DriverError> {
        run("resize2fs", &[image.as_os_str()]).await
    }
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

#[cfg(test)]
pub(crate) mod fake;

#[cfg(test)]
#[path = "host_tools_tests.rs"]
mod tests;
