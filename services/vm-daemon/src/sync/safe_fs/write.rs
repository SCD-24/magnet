//! Atomic, durable writes (temp file, fsync, rename, fsync of the directory) and no-replace
//! renames.

use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::Path;

use super::{
    check, cstr, fchmod, fchown_group, fstatat, hash_at, open_parent, open_root, openat, retry,
    split,
};

/// Attempts at picking an unused temp name before giving up.
const TMP_ATTEMPTS: usize = 8;

/// What the target of [`write_file_if`] must be right before it is replaced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expect {
    /// Nothing at all under the name.
    Absent,
    /// A regular file whose content has this SHA-256 (lowercase hex).
    Sha(String),
}

/// The target of a conditional write no longer matched what the caller expected.
#[derive(Debug)]
struct Changed;

impl std::fmt::Display for Changed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("target changed since it was read")
    }
}

impl std::error::Error for Changed {}

/// Whether `e` is the error of a [`write_file_if`] whose target did not match its [`Expect`].
#[must_use]
pub fn is_changed(e: &io::Error) -> bool {
    e.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync>::is::<Changed>)
}

fn changed() -> io::Error {
    io::Error::other(Changed)
}

fn tmp_name() -> io::Result<CString> {
    let mut buf = [0u8; 16];
    let mut filled = 0;
    while filled < buf.len() {
        // SAFETY: the pointer and length describe the unfilled tail of `buf`.
        let n =
            unsafe { libc::getrandom(buf[filled..].as_mut_ptr().cast(), buf.len() - filled, 0) };
        if n < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(e);
        }
        filled += usize::try_from(n).unwrap_or(0);
    }
    cstr(OsStr::new(&format!(".~sync-{}", hex::encode(buf))))
}

/// Writes the content and metadata, then fsyncs the temp file, so the rename that follows can
/// never make a name point at data that is not on disk yet.
fn fill(fd: OwnedFd, bytes: &[u8], file_mode: u32, gid: Option<u32>) -> io::Result<()> {
    let mut file = File::from(fd);
    file.write_all(bytes)?;
    fchown_group(file.as_raw_fd(), gid)?;
    fchmod(file.as_raw_fd(), file_mode)?;
    sync_file(&file)
}

fn sync_file(file: &File) -> io::Result<()> {
    #[cfg(test)]
    order::record(order::Step::SyncFile);
    file.sync_all()
}

/// Fsyncs the directory `dir`, so a rename made in it survives a crash. A filesystem that cannot
/// sync a directory (`EINVAL`) has nothing to flush, so that is not an error.
fn sync_dir(dir: RawFd) -> io::Result<()> {
    #[cfg(test)]
    order::record(order::Step::SyncDir);
    // SAFETY: `dir` is a live fd for the call.
    match retry(|| check(unsafe { libc::fsync(dir) })) {
        Err(e) if e.raw_os_error() == Some(libc::EINVAL) => Ok(()),
        other => other,
    }
}

/// Whether the entry `name` in `dir` is what `expect` asks for.
fn matches(dir: RawFd, name: &CStr, expect: Expect) -> io::Result<bool> {
    match expect {
        Expect::Absent => match fstatat(dir, name) {
            Ok(_) => Ok(false),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
            Err(e) => Err(e),
        },
        Expect::Sha(sha) => Ok(hash_at(dir, name)?.is_some_and(|(have, _)| have == sha)),
    }
}

fn renameat2(from_dir: RawFd, from: &CStr, to_dir: RawFd, to: &CStr, flags: u32) -> io::Result<()> {
    // SAFETY: both names are valid NUL-terminated strings and both dir fds are live.
    check(unsafe { libc::renameat2(from_dir, from.as_ptr(), to_dir, to.as_ptr(), flags) })
}

/// Checks `expect` against the target and renames the filled temp file over it. `Absent` uses
/// `RENAME_NOREPLACE`, so a name made after the check is not replaced either.
fn commit(pfd: RawFd, tmp: &CStr, last: &CStr, expect: Expect) -> io::Result<()> {
    let flags = if expect == Expect::Absent {
        libc::RENAME_NOREPLACE
    } else {
        0
    };
    if !matches(pfd, last, expect)? {
        return Err(changed());
    }
    #[cfg(test)]
    order::record(order::Step::Rename);
    match renameat2(pfd, tmp, pfd, last, flags) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(changed()),
        Err(e) => Err(e),
        Ok(()) => sync_dir(pfd),
    }
}

/// Writes `bytes` to `rel` under `root` atomically and durably (temp file, fsync, rename, fsync
/// of the parent directory: a crash leaves the old content or the new, never a truncated file),
/// creating missing directories with `dir_mode`, and giving files `file_mode`. With `gid` the
/// group is set. The target is only replaced when, right before the rename, it is what `expect`
/// says. The check reads the target through the parent fd without following symlinks.
///
/// # Errors
/// As [`super::open_read`], plus any write error; an error that [`is_changed`] recognises when
/// the target did not match. The target is then untouched and no temp file is left.
pub fn write_file_if(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    file_mode: u32,
    dir_mode: u32,
    gid: Option<u32>,
    expect: Expect,
) -> io::Result<()> {
    let comps = split(rel)?;
    let root_fd = open_root(root)?;
    let parent = open_parent(root_fd.as_raw_fd(), &comps, Some((dir_mode, gid)))?;
    let last = cstr(comps[comps.len() - 1])?;
    let pfd = parent.as_raw_fd();
    let mut attempt = 0;
    let (tmp, fd) = loop {
        let tmp = tmp_name()?;
        let flags =
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        match openat(pfd, &tmp, flags, 0o600) {
            Ok(fd) => break (tmp, fd),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && attempt + 1 < TMP_ATTEMPTS => {
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    };
    let result = fill(fd, bytes, file_mode, gid).and_then(|()| commit(pfd, &tmp, &last, expect));
    if result.is_err() {
        // SAFETY: valid string and live dir fd; best-effort cleanup.
        unsafe { libc::unlinkat(pfd, tmp.as_ptr(), 0) };
    }
    result
}

/// Renames `from` to `to` under `root`, both walked without following symlinks, refusing to
/// replace an existing `to` (`AlreadyExists`).
///
/// # Errors
/// As [`super::open_read`] for either path; `AlreadyExists` when `to` exists.
pub fn rename_noreplace(root: &Path, from: &str, to: &str) -> io::Result<()> {
    let from_comps = split(from)?;
    let to_comps = split(to)?;
    let root_fd = open_root(root)?;
    let from_parent = open_parent(root_fd.as_raw_fd(), &from_comps, None)?;
    let to_parent = open_parent(root_fd.as_raw_fd(), &to_comps, None)?;
    renameat2(
        from_parent.as_raw_fd(),
        &cstr(from_comps[from_comps.len() - 1])?,
        to_parent.as_raw_fd(),
        &cstr(to_comps[to_comps.len() - 1])?,
        libc::RENAME_NOREPLACE,
    )
}

/// The order of the durability steps of one write, recorded on the calling thread for tests.
#[cfg(test)]
pub(super) mod order {
    use std::cell::RefCell;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Step {
        SyncFile,
        Rename,
        SyncDir,
    }

    thread_local!(static STEPS: RefCell<Vec<Step>> = const { RefCell::new(Vec::new()) });

    pub fn record(step: Step) {
        STEPS.with(|s| s.borrow_mut().push(step));
    }

    /// Takes and clears the steps recorded on this thread.
    pub fn take() -> Vec<Step> {
        STEPS.with(|s| std::mem::take(&mut *s.borrow_mut()))
    }
}
