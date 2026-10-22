//! Symlink-safe file access under the synced root.
//!
//! The daemon touches `/shared` as root while agents can plant symlinks there. Every operation
//! here walks the path from an fd of the root with `openat(O_NOFOLLOW)` per component, so a
//! symlink in any component is refused (`ELOOP`) instead of followed.

use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

/// Attempts at picking an unused temp name before giving up.
const TMP_ATTEMPTS: usize = 8;

/// A file read through the safe walk.
#[derive(Debug)]
pub struct FileRead {
    /// The file content.
    pub bytes: Vec<u8>,
    /// The owner uid.
    pub uid: u32,
}

/// A file opened through the safe walk, with the metadata of the opened inode.
#[derive(Debug)]
pub struct Opened {
    file: File,
    /// The size reported by `fstat`.
    pub len: u64,
    /// The owner uid.
    pub uid: u32,
    /// Whether the inode is a regular file.
    pub is_file: bool,
    /// Whether the inode is a directory.
    pub is_dir: bool,
}

impl Opened {
    /// Reads the whole file.
    ///
    /// # Errors
    /// Any read error.
    pub fn read_all(mut self) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        self.file.read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

/// A directory this daemon just made was swapped for one it did not make.
#[derive(Debug)]
struct NotOurDir;

impl std::fmt::Display for NotOurDir {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("directory was replaced after it was created")
    }
}

impl std::error::Error for NotOurDir {}

/// Whether `e` means the path itself cannot be used, so retrying will not help: a symlink in it
/// (`ELOOP`), a file standing in for a directory (`ENOTDIR`), a directory standing in for a file
/// (`EISDIR`), a name too long for the filesystem, or a directory swapped in by someone else.
#[must_use]
pub fn is_unusable_path(e: &io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::ELOOP | libc::ENOTDIR | libc::EISDIR | libc::ENAMETOOLONG)
    ) || e
        .get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync>::is::<NotOurDir>)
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

fn geteuid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Whether `st` is a directory as `mkdirat(0o700)` by `euid` leaves it (the setgid bit comes
/// from a setgid parent).
fn is_fresh_own_dir(st: &libc::stat, euid: u32) -> bool {
    st.st_mode & libc::S_IFMT == libc::S_IFDIR && st.st_uid == euid && st.st_mode & 0o777 == 0o700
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

/// Opens the (trusted) root directory.
///
/// # Errors
/// Any open error.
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

/// Splits a relative path into normal components; anything else is `InvalidInput`.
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

/// Opens the parent directory of the last component, component by component without following
/// symlinks. With `create` (mode, gid) missing directories are made.
fn open_parent(
    root: RawFd,
    comps: &[&OsStr],
    create: Option<(u32, Option<u32>)>,
) -> io::Result<OwnedFd> {
    // SAFETY: `root` is live; dup gives an fd we own.
    let dup = unsafe { libc::fcntl(root, libc::F_DUPFD_CLOEXEC, 0) };
    check(dup)?;
    // SAFETY: `dup` is a fresh fd from fcntl.
    let mut cur = unsafe { OwnedFd::from_raw_fd(dup) };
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
                        // Between mkdirat and openat someone may have renamed another directory
                        // into the name: only re-own and re-mode the one made here.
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
    let fmt = st.st_mode & libc::S_IFMT;
    Ok(Opened {
        file: File::from(fd),
        len: u64::try_from(st.st_size).unwrap_or(0),
        uid: st.st_uid,
        is_file: fmt == libc::S_IFREG,
        is_dir: fmt == libc::S_IFDIR,
    })
}

/// Opens `rel` under `root` for reading without following symlinks and reports what it is,
/// without reading it. `Ok(None)` when it (or a parent) does not exist.
///
/// # Errors
/// `ELOOP` for a symlink in the path (see [`is_unusable_path`]), `ENOTDIR` for a file used as
/// a directory, `InvalidInput` for an unsafe path, other I/O errors.
pub fn open_read(root: &Path, rel: &str) -> io::Result<Option<Opened>> {
    match open_read_inner(root, rel) {
        Ok(o) => Ok(Some(o)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Reads the regular file `rel` under `root`. `Ok(None)` when it is missing or a directory.
///
/// # Errors
/// As [`open_read`]; also when the path is neither a regular file nor a directory, and
/// `FileTooLarge` when it holds more than `max_len` bytes (checked before reading).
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
    // Bounded too, in case the file grows after the size check.
    let mut bytes = Vec::new();
    (&opened.file)
        .take(max_len.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_len {
        return Err(too_large());
    }
    Ok(Some(FileRead { bytes, uid }))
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

fn fill_and_rename(
    pfd: RawFd,
    fd: OwnedFd,
    tmp: &CStr,
    last: &CStr,
    bytes: &[u8],
    file_mode: u32,
    gid: Option<u32>,
) -> io::Result<()> {
    let mut file = File::from(fd);
    file.write_all(bytes)?;
    fchown_group(file.as_raw_fd(), gid)?;
    fchmod(file.as_raw_fd(), file_mode)?;
    drop(file);
    // SAFETY: both names are valid strings and `pfd` is a live dir fd.
    check(unsafe { libc::renameat(pfd, tmp.as_ptr(), pfd, last.as_ptr()) })
}

/// Writes `bytes` to `rel` under `root` atomically (temp file plus rename), creating missing
/// directories with `dir_mode`, and giving files `file_mode`. With `gid` the group is set.
///
/// # Errors
/// As [`open_read`], plus any write error.
pub fn write_file(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    file_mode: u32,
    dir_mode: u32,
    gid: Option<u32>,
) -> io::Result<()> {
    let comps = split(rel)?;
    let root_fd = open_root(root)?;
    let parent = open_parent(root_fd.as_raw_fd(), &comps, Some((dir_mode, gid)))?;
    let last = cstr(comps[comps.len() - 1])?;
    let pfd = parent.as_fd().as_raw_fd();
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
    let result = fill_and_rename(pfd, fd, &tmp, &last, bytes, file_mode, gid);
    if result.is_err() {
        // SAFETY: valid string and live dir fd; best-effort cleanup.
        unsafe { libc::unlinkat(pfd, tmp.as_ptr(), 0) };
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stat(mode: u32, uid: u32) -> libc::stat {
        // SAFETY: an all-zero stat is a valid value of the plain C struct.
        let mut st: libc::stat = unsafe { MaybeUninit::zeroed().assume_init() };
        st.st_mode = mode;
        st.st_uid = uid;
        st
    }

    #[test]
    fn only_a_fresh_directory_of_this_user_counts_as_made_here() {
        assert!(is_fresh_own_dir(&stat(libc::S_IFDIR | 0o700, 0), 0));
        assert!(
            !is_fresh_own_dir(&stat(libc::S_IFDIR | 0o700, 20_001), 0),
            "agent's"
        );
        assert!(
            is_fresh_own_dir(&stat(libc::S_IFDIR | 0o2700, 0), 0),
            "setgid parent"
        );
        assert!(
            !is_fresh_own_dir(&stat(libc::S_IFDIR | 0o2770, 0), 0),
            "pre-existing"
        );
        assert!(!is_fresh_own_dir(&stat(libc::S_IFREG | 0o700, 0), 0));
    }

    #[test]
    fn a_swapped_directory_is_an_unusable_path() {
        let e = io::Error::new(io::ErrorKind::PermissionDenied, NotOurDir);
        assert!(is_unusable_path(&e));
        assert!(is_unusable_path(&io::Error::from_raw_os_error(
            libc::EISDIR
        )));
        assert!(!is_unusable_path(&io::Error::from_raw_os_error(
            libc::EACCES
        )));
        assert!(!is_unusable_path(&io::Error::from_raw_os_error(
            libc::ENOSPC
        )));
    }
}
