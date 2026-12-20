use std::ffi::{CStr, CString, OsStr};
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::Path;

use super::super::{check, cstr, dup, fstat, fstatat, open_root, openat, DIR_FLAGS};
use super::Dir;

pub const MAX_DEPTH: usize = 128;
const ATTEMPTS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    Removed,
    Missing,
}

#[derive(Debug)]
struct Refused(&'static str);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Refused {}

fn refused(why: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, Refused(why))
}

#[must_use]
#[allow(clippy::redundant_closure_for_method_calls)]
pub fn is_refused(e: &io::Error) -> bool {
    e.get_ref().is_some_and(|inner| inner.is::<Refused>())
}

#[derive(Debug, Clone, Copy)]
struct Owner {
    uid: u32,
    dev: libc::dev_t,
}

fn not_a_dir(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR))
}

fn open_dir_in(dir: RawFd, name: &CStr) -> io::Result<Option<OwnedFd>> {
    match openat(dir, name, DIR_FLAGS, 0) {
        Ok(fd) => Ok(Some(fd)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) if not_a_dir(&e) => Err(refused("not a directory")),
        Err(e) => Err(e),
    }
}

fn check_owned(fd: RawFd, owner: Owner) -> io::Result<()> {
    let st = fstat(fd)?;
    if st.st_uid != owner.uid || st.st_dev != owner.dev {
        return Err(refused("directory of another owner or filesystem"));
    }
    Ok(())
}

pub fn remove_owned(
    home_root: &Path,
    user: &str,
    parent: &str,
    name: &str,
    accept: impl Fn(u32) -> bool,
) -> io::Result<Removal> {
    let Some((home, owner)) = open_home(home_root, user, accept)? else {
        return Ok(Removal::Missing);
    };
    let Some(folder) = open_dir_in(home.as_raw_fd(), &cstr(OsStr::new(parent))?)? else {
        return Ok(Removal::Missing);
    };
    check_owned(folder.as_raw_fd(), owner)?;
    let removed = remove_entry(folder.as_raw_fd(), &cstr(OsStr::new(name))?, owner, 0)?;
    Ok(if removed {
        Removal::Removed
    } else {
        Removal::Missing
    })
}

fn open_home(
    home_root: &Path,
    user: &str,
    accept: impl Fn(u32) -> bool,
) -> io::Result<Option<(OwnedFd, Owner)>> {
    let root = open_root(home_root)?;
    let Some(home) = open_dir_in(root.as_raw_fd(), &cstr(OsStr::new(user))?)? else {
        return Ok(None);
    };
    let st = fstat(home.as_raw_fd())?;
    if !accept(st.st_uid) {
        return Err(refused("home of another owner"));
    }
    let owner = Owner {
        uid: st.st_uid,
        dev: st.st_dev,
    };
    Ok(Some((home, owner)))
}

fn remove_entry(dir: RawFd, name: &CStr, owner: Owner, depth: usize) -> io::Result<bool> {
    for _ in 0..ATTEMPTS {
        let st = match fstatat(dir, name) {
            Ok(st) => st,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        };
        let attempt = if st.st_mode & libc::S_IFMT == libc::S_IFDIR {
            remove_dir(dir, name, owner, depth)
        } else {
            unlink(dir, name, 0)
        };
        if let Some(removed) = attempt? {
            return Ok(removed);
        }
    }
    Err(io::Error::other(
        "scratch entry kept changing while removed",
    ))
}

fn unlink(dir: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<Option<bool>> {
    // SAFETY: `name` is a valid NUL-terminated string and `dir` a live directory fd.
    match check(unsafe { libc::unlinkat(dir, name.as_ptr(), flags) }) {
        Ok(()) => Ok(Some(true)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Some(false)),
        Err(e) if is_changed_kind(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

fn is_changed_kind(e: &io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::EISDIR | libc::ENOTDIR | libc::ENOTEMPTY | libc::EEXIST)
    )
}

fn remove_dir(dir: RawFd, name: &CStr, owner: Owner, depth: usize) -> io::Result<Option<bool>> {
    if depth >= MAX_DEPTH {
        return Err(refused("scratch folder too deep"));
    }
    let fd = match openat(dir, name, DIR_FLAGS, 0) {
        Ok(fd) => fd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Some(false)),
        Err(e) if not_a_dir(&e) => return Ok(None),
        Err(e) => return Err(e),
    };
    check_owned(fd.as_raw_fd(), owner)?;
    empty(&fd, owner, depth + 1)?;
    unlink(dir, name, libc::AT_REMOVEDIR)
}

fn empty(fd: &OwnedFd, owner: Owner, depth: usize) -> io::Result<()> {
    let mut dir = Dir::new(dup(fd.as_raw_fd())?)?;
    let mut names = Vec::new();
    while let Some(name) = dir.next_name()? {
        names.push(CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?);
    }
    for name in names {
        remove_entry(fd.as_raw_fd(), &name, owner, depth)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "remove_tree_tests.rs"]
mod tests;
