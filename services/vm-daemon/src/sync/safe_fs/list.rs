//! Listing a tree without following symlinks.

use std::ffi::CStr;
use std::io;
use std::os::fd::{AsRawFd, IntoRawFd, OwnedFd, RawFd};
use std::path::Path;
use std::ptr::NonNull;

use super::{
    cstr, dup, fstatat, is_unusable_path, open_parent, open_root, openat, split, DIR_FLAGS,
};

/// One entry found by [`list_files`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// The path relative to the root.
    pub rel: String,
    /// The owner uid.
    pub uid: u32,
    /// Whether it is a regular file (directories and symlinks are not).
    pub is_file: bool,
}

/// An open directory stream, closed on drop.
struct Dir(NonNull<libc::DIR>);

impl Dir {
    fn new(fd: OwnedFd) -> io::Result<Self> {
        let raw = fd.into_raw_fd();
        // SAFETY: `raw` is a live dir fd we own; on success the stream owns it.
        let dir = unsafe { libc::fdopendir(raw) };
        NonNull::new(dir).map(Dir).ok_or_else(|| {
            let e = io::Error::last_os_error();
            // SAFETY: fdopendir failed, so `raw` is still ours to close.
            unsafe { libc::close(raw) };
            e
        })
    }

    fn fd(&self) -> RawFd {
        // SAFETY: the stream is open until drop.
        unsafe { libc::dirfd(self.0.as_ptr()) }
    }

    /// The next name other than `.` and `..`, `None` at the end.
    fn next_name(&mut self) -> io::Result<Option<Vec<u8>>> {
        loop {
            // SAFETY: errno is thread-local; clearing it tells end of stream from an error.
            unsafe { *libc::__errno_location() = 0 };
            // SAFETY: the stream is open until drop.
            let ent = unsafe { libc::readdir(self.0.as_ptr()) };
            if ent.is_null() {
                let e = io::Error::last_os_error();
                return if e.raw_os_error() == Some(0) {
                    Ok(None)
                } else {
                    Err(e)
                };
            }
            // SAFETY: readdir returned a valid entry whose d_name is NUL-terminated and stays
            // valid until the next readdir on this stream; it is copied out here.
            let name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
            if name != b"." && name != b".." {
                return Ok(Some(name.to_vec()));
            }
        }
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        // SAFETY: the stream is open and closed only here.
        unsafe { libc::closedir(self.0.as_ptr()) };
    }
}

/// Opens the directory `rel` (`""` for the root itself) without following symlinks.
fn open_dir(root: RawFd, rel: &str) -> io::Result<OwnedFd> {
    if rel.is_empty() {
        return dup(root);
    }
    let comps = split(rel)?;
    let parent = open_parent(root, &comps, None)?;
    openat(
        parent.as_raw_fd(),
        &cstr(comps[comps.len() - 1])?,
        DIR_FLAGS,
        0,
    )
}

/// Lists every entry under the directory `rel` of `root` (`""` for the whole root),
/// recursively, sorted by path. Each directory is opened through its parent fd without following
/// symlinks, so a symlink is listed but never descended into. Names that are not UTF-8 are left
/// out (they cannot be synced), and so is a directory that vanishes or is swapped for something
/// else while listing.
///
/// # Errors
/// As [`super::open_read`] for `rel` itself, plus any error reading a directory.
pub fn list_files(root: &Path, rel: &str) -> io::Result<Vec<Entry>> {
    let root_fd = open_root(root)?;
    let mut out = Vec::new();
    let mut stack = list_dir(rel, open_dir(root_fd.as_raw_fd(), rel)?, &mut out)?;
    // Only paths are kept pending, never fds, so a wide tree cannot run out of descriptors.
    while let Some(dir_rel) = stack.pop() {
        match open_dir(root_fd.as_raw_fd(), &dir_rel) {
            Ok(fd) => stack.extend(list_dir(&dir_rel, fd, &mut out)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound || is_unusable_path(&e) => {}
            Err(e) => return Err(e),
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

/// Appends the entries of one directory to `out` and returns the child directories to visit.
fn list_dir(dir_rel: &str, fd: OwnedFd, out: &mut Vec<Entry>) -> io::Result<Vec<String>> {
    let mut dir = Dir::new(fd)?;
    let mut subdirs = Vec::new();
    while let Some(name) = dir.next_name()? {
        let Ok(name_str) = std::str::from_utf8(&name) else {
            continue;
        };
        let st = match fstatat(dir.fd(), &cstr(std::ffi::OsStr::new(name_str))?) {
            Ok(st) => st,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let child = if dir_rel.is_empty() {
            name_str.to_string()
        } else {
            format!("{dir_rel}/{name_str}")
        };
        let fmt = st.st_mode & libc::S_IFMT;
        if fmt == libc::S_IFDIR {
            subdirs.push(child.clone());
        }
        out.push(Entry {
            rel: child,
            uid: st.st_uid,
            is_file: fmt == libc::S_IFREG,
        });
    }
    Ok(subdirs)
}

pub(super) mod remove_tree;
