use std::io;
use std::os::fd::AsRawFd;
use std::path::Path;

use super::{check, cstr, fstatat, hash_at, open_parent, open_root, split};

pub fn remove_file_if(root: &Path, rel: &str, expect_sha: &str) -> io::Result<bool> {
    let comps = split(rel)?;
    let root_fd = open_root(root)?;
    let parent = match open_parent(root_fd.as_raw_fd(), &comps, None) {
        Ok(fd) => fd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    let pfd = parent.as_raw_fd();
    let last = cstr(comps[comps.len() - 1])?;
    let Some((sha, hashed)) = hash_at(pfd, &last)? else {
        return Ok(false);
    };
    if sha != expect_sha {
        return Ok(false);
    }
    let now = match fstatat(pfd, &last) {
        Ok(st) => st,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if (now.st_dev, now.st_ino) != (hashed.st_dev, hashed.st_ino) {
        return Ok(false);
    }
    // SAFETY: `last` is a valid NUL-terminated string and `pfd` a live dir fd.
    match check(unsafe { libc::unlinkat(pfd, last.as_ptr(), 0) }) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}
