use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Read};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

use sha2::{Digest, Sha256};

mod list;
mod perms;
mod remove;
#[cfg(test)]
mod tests;
mod write;

pub use self::{
    list::remove_tree::{is_refused, remove_owned, Removal},
    list::{list_files, Entry},
    perms::{normalize_path, normalize_tree},
    remove::remove_file_if,
    write::{is_changed, rename_noreplace, write_file_if, Expect},
};

#[derive(Debug)]
pub struct FileRead {
    pub bytes: Vec<u8>,
    pub uid: u32,
}

#[derive(Debug)]
pub struct Opened {
    file: File,
    pub len: u64,
    pub uid: u32,
    pub is_file: bool,
    pub is_dir: bool,
}

impl Opened {
    pub fn read_all(mut self) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        self.file.read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

impl AsFd for Opened {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.file.as_fd()
    }
}

#[derive(Debug)]
struct NotOurDir;

impl std::fmt::Display for NotOurDir {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("directory was replaced after it was created")
    }
}

impl std::error::Error for NotOurDir {}

#[derive(Debug)]
struct MultiplyLinked;

impl std::fmt::Display for MultiplyLinked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("file has several links")
    }
}

impl std::error::Error for MultiplyLinked {}

#[must_use]
pub fn is_unusable_path(e: &io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::ELOOP | libc::ENOTDIR | libc::EISDIR | libc::ENAMETOOLONG)
    ) || e
        .get_ref()
        .is_some_and(|inner| inner.is::<NotOurDir>() || inner.is::<MultiplyLinked>())
}

#[must_use]
#[allow(clippy::redundant_closure_for_method_calls)]
pub fn is_multiply_linked_err(e: &io::Error) -> bool {
    e.get_ref()
        .is_some_and(|inner| inner.is::<MultiplyLinked>())
}

fn cstr(name: &OsStr) -> io::Result<CString> {
    CString::new(name.as_bytes()).map_err(|_| io::ErrorKind::InvalidInput.into())
}

fn retry<T>(mut f: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    loop {
        match f() {
            Err(e) if e.raw_os_error() == Some(libc::EINTR) => {}
            other => return other,
        }
    }
}

fn openat(dir: RawFd, name: &CStr, flags: libc::c_int, mode: u32) -> io::Result<OwnedFd> {
    retry(|| {
        // SAFETY: `name` is a valid NUL-terminated string and `dir` is a live fd for the call.
        let fd = unsafe { libc::openat(dir, name.as_ptr(), flags, mode) };
        if fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            // SAFETY: `fd` was just returned by openat and is owned by nobody else.
            Ok(unsafe { OwnedFd::from_raw_fd(fd) })
        }
    })
}

fn check(rc: libc::c_int) -> io::Result<()> {
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn fstat(fd: RawFd) -> io::Result<libc::stat> {
    let mut st = MaybeUninit::<libc::stat>::zeroed();
    // SAFETY: `st` points to writable memory of the right size; `fd` is live.
    check(unsafe { libc::fstat(fd, st.as_mut_ptr()) })?;
    // SAFETY: fstat succeeded, so it initialised the struct.
    Ok(unsafe { st.assume_init() })
}

fn fstatat(dir: RawFd, name: &CStr) -> io::Result<libc::stat> {
    let mut st = MaybeUninit::<libc::stat>::zeroed();
    // SAFETY: `name` is a valid NUL-terminated string, `st` points to writable memory of the
    // right size and `dir` is live.
    check(unsafe {
        libc::fstatat(
            dir,
            name.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    })?;
    // SAFETY: fstatat succeeded, so it initialised the struct.
    Ok(unsafe { st.assume_init() })
}

fn geteuid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

fn is_fresh_own_dir(st: &libc::stat, euid: u32) -> bool {
    st.st_mode & libc::S_IFMT == libc::S_IFDIR && st.st_uid == euid && st.st_mode & 0o777 == 0o700
}

fn is_multiply_linked(st: &libc::stat) -> bool {
    st.st_mode & libc::S_IFMT == libc::S_IFREG && st.st_nlink > 1
}

fn fchown_group(fd: RawFd, gid: Option<u32>) -> io::Result<()> {
    match gid {
        // SAFETY: `fd` is live; uid `-1` leaves the owner unchanged.
        Some(g) => check(unsafe { libc::fchown(fd, libc::uid_t::MAX, g) }),
        None => Ok(()),
    }
}

fn fchmod(fd: RawFd, mode: u32) -> io::Result<()> {
    // SAFETY: `fd` is live.
    check(unsafe { libc::fchmod(fd, mode) })
}

pub fn open_root(root: &Path) -> io::Result<OwnedFd> {
    let c = cstr(root.as_os_str())?;
    let fd = retry(|| {
        // SAFETY: `c` is a valid NUL-terminated string that outlives the call.
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(fd)
        }
    })?;
    // SAFETY: `fd` was just returned by open and is owned by nobody else.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn split(rel: &str) -> io::Result<Vec<&OsStr>> {
    let mut out = Vec::new();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(n) => out.push(n),
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        }
    }
    if out.is_empty() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(out)
}

const DIR_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

fn dup(fd: RawFd) -> io::Result<OwnedFd> {
    // SAFETY: `fd` is live; dup gives an fd we own.
    let dup = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    check(dup)?;
    // SAFETY: `dup` is a fresh fd from fcntl.
    Ok(unsafe { OwnedFd::from_raw_fd(dup) })
}

fn open_parent(
    root: RawFd,
    comps: &[&OsStr],
    create: Option<(u32, Option<u32>)>,
) -> io::Result<OwnedFd> {
    let mut cur = dup(root)?;
    for name in &comps[..comps.len() - 1] {
        let c = cstr(name)?;
        let next = match openat(cur.as_raw_fd(), &c, DIR_FLAGS, 0) {
            Ok(fd) => fd,
            Err(e) if e.kind() == io::ErrorKind::NotFound && create.is_some() => {
                let (mode, gid) = create.unwrap_or((0, None));
                // SAFETY: `c` is a valid string and `cur` a live dir fd.
                let rc = unsafe { libc::mkdirat(cur.as_raw_fd(), c.as_ptr(), 0o700) };
                match check(rc) {
                    Ok(()) => {
                        let fd = openat(cur.as_raw_fd(), &c, DIR_FLAGS, 0)?;
                        if !is_fresh_own_dir(&fstat(fd.as_raw_fd())?, geteuid()) {
                            return Err(io::Error::new(io::ErrorKind::PermissionDenied, NotOurDir));
                        }
                        fchown_group(fd.as_raw_fd(), gid)?;
                        fchmod(fd.as_raw_fd(), mode)?;
                        fd
                    }
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                        openat(cur.as_raw_fd(), &c, DIR_FLAGS, 0)?
                    }
                    Err(e) => return Err(e),
                }
            }
            Err(e) => return Err(e),
        };
        cur = next;
    }
    Ok(cur)
}

fn open_read_inner(root: &Path, rel: &str) -> io::Result<Opened> {
    let comps = split(rel)?;
    let root_fd = open_root(root)?;
    let parent = open_parent(root_fd.as_raw_fd(), &comps, None)?;
    let last = cstr(comps[comps.len() - 1])?;
    let fd = openat(
        parent.as_raw_fd(),
        &last,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
        0,
    )?;
    let st = fstat(fd.as_raw_fd())?;
    if is_multiply_linked(&st) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            MultiplyLinked,
        ));
    }
    let fmt = st.st_mode & libc::S_IFMT;
    Ok(Opened {
        file: File::from(fd),
        len: u64::try_from(st.st_size).unwrap_or(0),
        uid: st.st_uid,
        is_file: fmt == libc::S_IFREG,
        is_dir: fmt == libc::S_IFDIR,
    })
}

pub fn open_read(root: &Path, rel: &str) -> io::Result<Option<Opened>> {
    match open_read_inner(root, rel) {
        Ok(o) => Ok(Some(o)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub fn read_file(root: &Path, rel: &str, max_len: u64) -> io::Result<Option<FileRead>> {
    let Some(opened) = open_read(root, rel)? else {
        return Ok(None);
    };
    if opened.is_dir {
        return Ok(None);
    }
    if !opened.is_file {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let too_large = || io::Error::new(io::ErrorKind::FileTooLarge, "file too large");
    if opened.len > max_len {
        return Err(too_large());
    }
    let uid = opened.uid;
    let mut bytes = Vec::new();
    (&opened.file)
        .take(max_len.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_len {
        return Err(too_large());
    }
    Ok(Some(FileRead { bytes, uid }))
}

fn hash_at(dir: RawFd, name: &CStr) -> io::Result<Option<(String, libc::stat)>> {
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
    let fd = match openat(dir, name, flags, 0) {
        Ok(fd) => fd,
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ELOOP) => {
            return Ok(None)
        }
        Err(e) => return Err(e),
    };
    let st = fstat(fd.as_raw_fd())?;
    if st.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Ok(None);
    }
    let mut file = File::from(fd);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8 * 1024];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(Some((hex::encode(hasher.finalize()), st)))
}
