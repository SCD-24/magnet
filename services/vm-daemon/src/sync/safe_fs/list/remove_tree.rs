//! Removing a folder of an agent's home as root without following a symlink.
//!
//! The agent owns its home and can swap any name in it for a symlink at any moment. So the walk
//! never resolves a path: each directory is opened through its parent's fd with
//! `openat(O_NOFOLLOW | O_DIRECTORY)`, each name is unlinked through the fd of the directory
//! holding it, and a directory is entered only when its owner is the home's owner and it sits on
//! the home's filesystem. A symlink is unlinked as a link; what it points at is never touched.

use std::ffi::{CStr, CString, OsStr};
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::Path;

use super::super::{check, cstr, dup, fstat, fstatat, open_root, openat, DIR_FLAGS};
use super::Dir;

/// How deep below the removed folder the walk enters; each level holds one fd open.
pub const MAX_DEPTH: usize = 128;
/// How often one name is tried again when it changes under the walk.
const ATTEMPTS: usize = 3;

/// What [`remove_owned`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    /// The name was there and is gone now.
    Removed,
    /// The home, the folder holding the name, or the name itself was missing.
    Missing,
}

/// The walk refused a path: a symlink or a non-directory where a directory must be, a directory
/// of another owner or filesystem, or a tree deeper than [`MAX_DEPTH`].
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

/// Whether `e` is a refusal of [`remove_owned`], as opposed to an I/O failure worth a retry.
#[must_use]
#[allow(clippy::redundant_closure_for_method_calls)] // `dyn Error::is` has no usable path
pub fn is_refused(e: &io::Error) -> bool {
    e.get_ref().is_some_and(|inner| inner.is::<Refused>())
}

/// Who the walk may enter directories of: the home's owner, on the home's filesystem.
#[derive(Debug, Clone, Copy)]
struct Owner {
    uid: u32,
    dev: libc::dev_t,
}

/// Whether `e` says the name is a symlink or not a directory.
fn not_a_dir(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR))
}

/// Opens the directory `name` in `dir` without following a symlink; `None` when it is missing,
/// refused when it is anything but a directory.
fn open_dir_in(dir: RawFd, name: &CStr) -> io::Result<Option<OwnedFd>> {
    match openat(dir, name, DIR_FLAGS, 0) {
        Ok(fd) => Ok(Some(fd)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) if not_a_dir(&e) => Err(refused("not a directory")),
        Err(e) => Err(e),
    }
}

/// Refuses the opened directory `fd` unless `owner` owns it on `owner`'s filesystem.
fn check_owned(fd: RawFd, owner: Owner) -> io::Result<()> {
    let st = fstat(fd)?;
    if st.st_uid != owner.uid || st.st_dev != owner.dev {
        return Err(refused("directory of another owner or filesystem"));
    }
    Ok(())
}

/// Removes `name` from the folder `parent` of the home `user` under `home_root`, with everything
/// under it, as described in the module doc. The home is accepted only when `accept` takes its
/// owner's uid, and `parent` only when that uid owns it. A refusal ([`is_refused`]) leaves the
/// rest as it is, part of the tree possibly removed already.
///
/// # Errors
/// A refusal, or any I/O error of the walk.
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

/// Opens the home `user` under `home_root` without following a symlink, with its owner; `None`
/// when it is missing, refused unless `accept` takes the owner's uid.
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

/// Removes `name` in `dir`, `depth` levels below the removed folder; `false` when it was missing.
/// A name that changes under the walk (a directory swapped for a link, a folder written to) is
/// tried again, [`ATTEMPTS`] times in all.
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

/// `unlinkat` of `name` in `dir` with `flags`: `Some(true)` once removed, `Some(false)` when it was
/// gone already, `None` when it changed kind or filled up meanwhile, so the caller tries again.
fn unlink(dir: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<Option<bool>> {
    // SAFETY: `name` is a valid NUL-terminated string and `dir` a live directory fd.
    match check(unsafe { libc::unlinkat(dir, name.as_ptr(), flags) }) {
        Ok(()) => Ok(Some(true)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Some(false)),
        Err(e) if is_changed_kind(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Whether `e` from `unlinkat` means the name changed kind or a directory filled up meanwhile.
fn is_changed_kind(e: &io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::EISDIR | libc::ENOTDIR | libc::ENOTEMPTY | libc::EEXIST)
    )
}

/// Empties and removes the directory `name` in `dir`, as [`unlink`] answers.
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

/// Removes everything in the directory `fd`, `depth` levels below the removed folder. The names
/// are read first and removed after, so removing never disturbs the reading.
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
