use std::ffi::OsStr;
use std::fmt::Debug;
use std::path::Path;
use std::process::Stdio;

use async_trait::async_trait;
use tokio::process::Command;

use super::DriverError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckRun {
    pub code: Option<i32>,
    pub status: String,
    pub stdout: String,
}

#[async_trait]
pub trait HostTools: Send + Sync + Debug + 'static {
    async fn copy_sparse(&self, src: &Path, dst: &Path) -> Result<(), DriverError>;

    async fn make_ext4(&self, image: &Path, label: Option<&str>) -> Result<(), DriverError>;

    async fn make_ext4_from_dir(&self, image: &Path, dir: &Path) -> Result<(), DriverError>;

    async fn check_ext4(&self, image: &Path) -> std::io::Result<CheckRun>;

    async fn grow_ext4(&self, image: &Path) -> Result<(), DriverError>;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LinuxHostTools;

#[async_trait]
impl HostTools for LinuxHostTools {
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

    async fn make_ext4(&self, image: &Path, label: Option<&str>) -> Result<(), DriverError> {
        let mut args: Vec<&OsStr> = vec![OsStr::new("-F"), OsStr::new("-q")];
        if let Some(label) = label {
            args.extend([OsStr::new("-L"), OsStr::new(label)]);
        }
        args.push(image.as_os_str());
        run("mkfs.ext4", &args).await
    }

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

    async fn grow_ext4(&self, image: &Path) -> Result<(), DriverError> {
        run("resize2fs", &[image.as_os_str()]).await
    }
}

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
