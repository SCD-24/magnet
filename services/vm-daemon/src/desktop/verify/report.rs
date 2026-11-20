//! The report file a check of a checked run leaves in the tree: read as root without following
//! a link, capped per check and per run, and kept beside the run's status file until the same
//! prune removes it. The status file itself records only whether a report was cut.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use guard_proto::vmdaemon::v1::{VerifyCheck, VerifyCheckResult};

use super::tree::Job;
use super::Status;
use crate::sync::safe_fs;

/// Most bytes of one check's report.
pub(crate) const REPORT_MAX_BYTES: usize = 131_072;
/// Most bytes of the reports of one run, together.
pub(crate) const RUN_REPORT_BUDGET: usize = 1_048_576;
/// Reads the report `rel` under the tree `tree_root`: at most `REPORT_MAX_BYTES` and
/// `budget` bytes, and whether it held more. A path with a symlink anywhere, a file that is not
/// regular, not `owner`'s or has another link, a missing file and an unsafe path give no bytes.
#[must_use]
pub(crate) fn read_report(
    tree_root: &Path,
    rel: &str,
    owner: u32,
    budget: usize,
) -> (Vec<u8>, bool) {
    let cap = REPORT_MAX_BYTES.min(budget);
    let Some(file) = open_report(tree_root, rel, owner) else {
        return (Vec::new(), false);
    };
    let mut bytes = Vec::new();
    let limit = u64::try_from(cap).unwrap_or(u64::MAX).saturating_add(1);
    if file.take(limit).read_to_end(&mut bytes).is_err() {
        return (Vec::new(), false);
    }
    let truncated = bytes.len() > cap;
    bytes.truncate(cap);
    (bytes, truncated)
}

/// Like [`read_report`], owned by whoever owns the tree: the verify unit's user made the tree
/// (`install -o VERIFY_USER`), so the uid is the image's own and is never repeated here. A tree
/// that cannot be read gives no bytes.
#[must_use]
pub(crate) fn read_tree_report(tree_root: &Path, rel: &str, budget: usize) -> (Vec<u8>, bool) {
    match std::fs::metadata(tree_root) {
        Ok(meta) => read_report(tree_root, rel, meta.uid(), budget),
        Err(_) => (Vec::new(), false),
    }
}

/// The report opened through the no-follow walk, when it is a regular file of `owner` with
/// one link, as the opened inode says.
fn open_report(tree_root: &Path, rel: &str, owner: u32) -> Option<File> {
    let opened = safe_fs::open_read(tree_root, rel).ok()??;
    let file = File::from(opened.as_fd().try_clone_to_owned().ok()?);
    let meta = file.metadata().ok()?;
    let fits = meta.file_type().is_file() && meta.uid() == owner && meta.nlink() == 1;
    fits.then_some(file)
}

/// Where the report of check `id` of `run` is kept under the status root `root`.
fn report_file(root: &Path, run: &str, id: &str) -> PathBuf {
    root.join(run).join(format!("report-{id}"))
}

/// Writes `bytes` as the report of check `id`: root's, `0600`, beside the status file.
fn save_report(root: &Path, run: &str, id: &str, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    options.open(report_file(root, run, id))?.write_all(bytes)
}

/// After a check of `job` that ran and names a report: reads it within `budget`, which it
/// lowers, keeps the bytes under `root` and flags `result` when the report was cut.
pub(super) fn keep_report(
    root: &Path,
    job: &Job,
    check: &VerifyCheck,
    budget: &mut usize,
    result: &mut VerifyCheckResult,
) {
    if !result.ran || check.report_path.is_empty() {
        return;
    }
    let tree = job.places.tree();
    let (bytes, truncated) = read_tree_report(Path::new(&tree), &check.report_path, *budget);
    *budget -= bytes.len();
    result.report_truncated = truncated;
    if bytes.is_empty() {
        return;
    }
    if let Err(e) = save_report(root, &job.spec.run, &check.id, &bytes) {
        tracing::warn!(run = %job.spec.run, check = %check.id, error = %e, "cannot keep a verify report");
    }
}

/// Fills the `report` of every check of `status` from the reports kept for `run`.
pub(super) fn fill_reports(root: &Path, run: &str, status: &mut Status) {
    for result in &mut status.results {
        let Ok(file) = File::open(report_file(root, run, &result.id)) else {
            continue;
        };
        let limit = u64::try_from(REPORT_MAX_BYTES).unwrap_or(u64::MAX);
        let mut bytes = Vec::new();
        if file.take(limit).read_to_end(&mut bytes).is_ok() {
            result.report = bytes;
        }
    }
}

#[cfg(test)]
#[path = "../verify_report_tests.rs"]
mod tests;
