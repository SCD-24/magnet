use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use guard_proto::vmdaemon::v1::{VerifyCheck, VerifyCheckResult};

use super::tree::Job;
use super::Status;
use crate::sync::safe_fs;

pub(crate) const REPORT_MAX_BYTES: usize = 131_072;
pub(crate) const RUN_REPORT_BUDGET: usize = 1_048_576;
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

#[must_use]
pub(crate) fn read_tree_report(tree_root: &Path, rel: &str, budget: usize) -> (Vec<u8>, bool) {
    match std::fs::metadata(tree_root) {
        Ok(meta) => read_report(tree_root, rel, meta.uid(), budget),
        Err(_) => (Vec::new(), false),
    }
}

fn open_report(tree_root: &Path, rel: &str, owner: u32) -> Option<File> {
    let opened = safe_fs::open_read(tree_root, rel).ok()??;
    let file = File::from(opened.as_fd().try_clone_to_owned().ok()?);
    let meta = file.metadata().ok()?;
    let fits = meta.file_type().is_file() && meta.uid() == owner && meta.nlink() == 1;
    fits.then_some(file)
}

fn report_file(root: &Path, run: &str, id: &str) -> PathBuf {
    root.join(run).join(format!("report-{id}"))
}

fn save_report(root: &Path, run: &str, id: &str, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    options.open(report_file(root, run, id))?.write_all(bytes)
}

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
