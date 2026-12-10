//! [`FakeHostTools`]: a [`HostTools`] that runs no program. It records each call, copies files
//! with `std::fs::copy` (so what is copied can be checked), leaves every image as it is, and
//! answers a check with the exit codes the test queued.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use async_trait::async_trait;

use super::{CheckRun, HostTools};
use crate::driver::DriverError;

/// One call a [`FakeHostTools`] saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Call {
    CopySparse(PathBuf, PathBuf),
    MakeExt4(PathBuf, Option<String>),
    MakeExt4FromDir(PathBuf, PathBuf),
    CheckExt4(PathBuf),
    GrowExt4(PathBuf),
}

/// The result of one queued check: an exit code, a kill by signal, or a tool that did not run.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Check {
    Exit(i32),
    /// An exit code with this text on standard output.
    ExitPrinting(i32, &'static str),
    Killed,
    CannotRun,
}

/// Records calls and answers checks from a queue (an empty queue answers a clean exit 0).
#[derive(Debug, Default)]
pub(crate) struct FakeHostTools {
    calls: Mutex<Vec<Call>>,
    checks: Mutex<VecDeque<Check>>,
    failing: Mutex<Option<&'static str>>,
}

impl FakeHostTools {
    /// A fake whose next checks answer `checks`, in order.
    pub(crate) fn with_checks(checks: impl IntoIterator<Item = Check>) -> Self {
        let fake = Self::default();
        fake.checks.lock().unwrap().extend(checks);
        fake
    }

    /// Makes every call of the operation named `op` (`"copy"`, `"mkfs"`, `"mkfs_dir"`, `"grow"`)
    /// fail with a driver error.
    pub(crate) fn fail(&self, op: &'static str) {
        *self.failing.lock().unwrap() = Some(op);
    }

    /// The calls so far, in order.
    pub(crate) fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    fn record(&self, call: Call, op: &'static str) -> Result<(), DriverError> {
        self.calls.lock().unwrap().push(call);
        if *self.failing.lock().unwrap() == Some(op) {
            return Err(DriverError::new(format!("{op}: failed on purpose")));
        }
        Ok(())
    }
}

#[async_trait]
impl HostTools for FakeHostTools {
    async fn copy_sparse(&self, src: &Path, dst: &Path) -> Result<(), DriverError> {
        self.record(Call::CopySparse(src.into(), dst.into()), "copy")?;
        std::fs::copy(src, dst)
            .map(drop)
            .map_err(|e| DriverError::new(format!("cp: {}: {e}", src.display())))
    }

    async fn make_ext4(&self, image: &Path, label: Option<&str>) -> Result<(), DriverError> {
        self.record(
            Call::MakeExt4(image.into(), label.map(str::to_string)),
            "mkfs",
        )
    }

    async fn make_ext4_from_dir(&self, image: &Path, dir: &Path) -> Result<(), DriverError> {
        self.record(Call::MakeExt4FromDir(image.into(), dir.into()), "mkfs_dir")
    }

    async fn check_ext4(&self, image: &Path) -> std::io::Result<CheckRun> {
        self.calls
            .lock()
            .unwrap()
            .push(Call::CheckExt4(image.into()));
        let next = self.checks.lock().unwrap().pop_front();
        match next.unwrap_or(Check::Exit(0)) {
            Check::Exit(code) => Ok(CheckRun {
                code: Some(code),
                status: format!("exit status: {code}"),
                stdout: format!("{} contains errors\n", image.display()),
            }),
            Check::ExitPrinting(code, text) => Ok(CheckRun {
                code: Some(code),
                status: format!("exit status: {code}"),
                stdout: text.to_string(),
            }),
            Check::Killed => Ok(CheckRun {
                code: None,
                status: "signal: 9 (SIGKILL)".into(),
                stdout: String::new(),
            }),
            Check::CannotRun => Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
        }
    }

    async fn grow_ext4(&self, image: &Path) -> Result<(), DriverError> {
        self.record(Call::GrowExt4(image.into()), "grow")
    }
}
