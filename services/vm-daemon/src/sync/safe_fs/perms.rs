use std::ffi::{CStr, CString, OsStr};
use std::io;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::Path;

use super::list::Dir;
use super::{
    check, cstr, dup, fchmod, fchown_group, fstat, fstatat, is_multiply_linked, open_root, openat,
    split, DIR_FLAGS,
};

const MAX_DEPTH: usize = 128;
const FILE_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
const DEFAULT_ACL_XATTR: &CStr = c"system.posix_acl_default";
const ACCESS_ACL_XATTR: &CStr = c"system.posix_acl_access";

#[must_use]
pub fn shared_file_mode(mode: u32) -> u32 {
    let mut out = (mode & 0o770) | 0o660;
    if mode & 0o100 != 0 {
        out |= 0o010;
    }
    out
}

fn read_xattr(fd: RawFd, name: &CStr) -> Option<Vec<u8>> {
    // SAFETY: `fd` is a live fd, `name` is NUL-terminated, and size 0 queries the length.
    let len = unsafe { libc::fgetxattr(fd, name.as_ptr(), std::ptr::null_mut(), 0) };
    if len <= 0 {
        return None;
    }
    let size = usize::try_from(len).ok()?;
    let mut buf = vec![0u8; size];
    // SAFETY: `buf` has `size` writable bytes and `fd`/`name` are valid.
    let got = unsafe { libc::fgetxattr(fd, name.as_ptr(), buf.as_mut_ptr().cast(), size) };
    if got <= 0 {
        return None;
    }
    buf.truncate(usize::try_from(got).ok()?);
    Some(buf)
}

fn write_xattr(fd: RawFd, name: &CStr, value: &[u8]) {
    // SAFETY: `fd` is live, `name` is NUL-terminated, and `value` lives across the call.
    let _ = unsafe { libc::fsetxattr(fd, name.as_ptr(), value.as_ptr().cast(), value.len(), 0) };
}

fn clear_access_acl(fd: RawFd) -> bool {
    if read_xattr(fd, ACCESS_ACL_XATTR).is_none() {
        return false;
    }
    // SAFETY: `fd` is live and `ACCESS_ACL_XATTR` is NUL-terminated.
    check(unsafe { libc::fremovexattr(fd, ACCESS_ACL_XATTR.as_ptr()) }).is_ok()
}

fn fix_dir(
    fd: RawFd,
    st: &libc::stat,
    dir_mode: u32,
    gid: Option<u32>,
    default_acl: Option<&[u8]>,
) {
    let chowned = gid.is_some_and(|g| st.st_gid != g) && fchown_group(fd, gid).is_ok();
    let cleared = clear_access_acl(fd);
    let mut wrote_acl = false;
    if let Some(acl) = default_acl {
        if read_xattr(fd, DEFAULT_ACL_XATTR).as_deref() != Some(acl) {
            write_xattr(fd, DEFAULT_ACL_XATTR, acl);
            wrote_acl = true;
        }
    }
    if chowned || cleared || wrote_acl || (st.st_mode & 0o7777) != dir_mode {
        let _ = fchmod(fd, dir_mode);
    }
}

fn fix_file(fd: RawFd, st: &libc::stat, gid: Option<u32>) {
    let chowned = gid.is_some_and(|g| st.st_gid != g) && fchown_group(fd, gid).is_ok();
    let cleared = clear_access_acl(fd);
    let target = shared_file_mode(st.st_mode);
    if chowned || cleared || (st.st_mode & 0o7777) != target {
        let _ = fchmod(fd, target);
    }
}

fn open_entry_file(dir_fd: RawFd, name: &CStr, root_dev: libc::dev_t, gid: Option<u32>) {
    let Ok(fd) = openat(dir_fd, name, FILE_FLAGS, 0) else {
        return;
    };
    let Ok(st) = fstat(fd.as_raw_fd()) else {
        return;
    };
    if st.st_mode & libc::S_IFMT != libc::S_IFREG
        || st.st_dev != root_dev
        || is_multiply_linked(&st)
    {
        return;
    }
    fix_file(fd.as_raw_fd(), &st, gid);
}

fn open_entry_dir(
    dir_fd: RawFd,
    name: &CStr,
    root_dev: libc::dev_t,
    dir_mode: u32,
    gid: Option<u32>,
    default_acl: Option<&[u8]>,
) -> Option<OwnedFd> {
    let fd = openat(dir_fd, name, DIR_FLAGS, 0).ok()?;
    let st = fstat(fd.as_raw_fd()).ok()?;
    if st.st_mode & libc::S_IFMT != libc::S_IFDIR || st.st_dev != root_dev {
        return None;
    }
    fix_dir(fd.as_raw_fd(), &st, dir_mode, gid, default_acl);
    Some(fd)
}

fn walk_from(
    start: OwnedFd,
    root_dev: libc::dev_t,
    dir_mode: u32,
    gid: Option<u32>,
    default_acl: Option<&[u8]>,
) -> io::Result<()> {
    let mut stack = vec![(start, 0usize)];
    while let Some((fd, depth)) = stack.pop() {
        let mut dir = Dir::new(fd)?;
        while let Some(name) = dir.next_name()? {
            let Ok(c_name) = CString::new(name) else {
                continue;
            };
            let Ok(st) = fstatat(dir.fd(), &c_name) else {
                continue;
            };
            if st.st_dev != root_dev {
                continue;
            }
            match st.st_mode & libc::S_IFMT {
                libc::S_IFDIR => {
                    if let Some(child) =
                        open_entry_dir(dir.fd(), &c_name, root_dev, dir_mode, gid, default_acl)
                    {
                        if depth < MAX_DEPTH {
                            stack.push((child, depth + 1));
                        }
                    }
                }
                libc::S_IFREG => open_entry_file(dir.fd(), &c_name, root_dev, gid),
                _ => {}
            }
        }
    }
    Ok(())
}

fn open_and_fix_ancestors(
    root_fd: RawFd,
    comps: &[&OsStr],
    root_dev: libc::dev_t,
    dir_mode: u32,
    gid: Option<u32>,
    default_acl: Option<&[u8]>,
) -> io::Result<Option<OwnedFd>> {
    let mut cur = dup(root_fd)?;
    for comp in comps {
        let name = cstr(comp)?;
        let Some(next) =
            open_entry_dir(cur.as_raw_fd(), &name, root_dev, dir_mode, gid, default_acl)
        else {
            return Ok(None);
        };
        cur = next;
    }
    Ok(Some(cur))
}

pub fn normalize_tree(root: &Path, rel: &str, dir_mode: u32, gid: Option<u32>) -> io::Result<()> {
    let root_fd = open_root(root)?;
    let root_dev = fstat(root_fd.as_raw_fd())?.st_dev;
    let default_acl = read_xattr(root_fd.as_raw_fd(), DEFAULT_ACL_XATTR);
    let start = if rel.is_empty() {
        dup(root_fd.as_raw_fd())?
    } else {
        let comps = split(rel)?;
        let Some(fd) = open_and_fix_ancestors(
            root_fd.as_raw_fd(),
            &comps,
            root_dev,
            dir_mode,
            gid,
            default_acl.as_deref(),
        )?
        else {
            return Ok(());
        };
        fd
    };
    walk_from(start, root_dev, dir_mode, gid, default_acl.as_deref())
}

pub fn normalize_path(root: &Path, rel: &str, dir_mode: u32, gid: Option<u32>) -> io::Result<()> {
    let comps = split(rel)?;
    let root_fd = open_root(root)?;
    let root_dev = fstat(root_fd.as_raw_fd())?.st_dev;
    let default_acl = read_xattr(root_fd.as_raw_fd(), DEFAULT_ACL_XATTR);
    let Some(parent) = open_and_fix_ancestors(
        root_fd.as_raw_fd(),
        &comps[..comps.len() - 1],
        root_dev,
        dir_mode,
        gid,
        default_acl.as_deref(),
    )?
    else {
        return Ok(());
    };
    let last = cstr(comps[comps.len() - 1])?;
    let st = match fstatat(parent.as_raw_fd(), &last) {
        Ok(st) => st,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if st.st_dev != root_dev {
        return Ok(());
    }
    match st.st_mode & libc::S_IFMT {
        libc::S_IFDIR => {
            if let Some(child) = open_entry_dir(
                parent.as_raw_fd(),
                &last,
                root_dev,
                dir_mode,
                gid,
                default_acl.as_deref(),
            ) {
                walk_from(child, root_dev, dir_mode, gid, default_acl.as_deref())?;
            }
        }
        libc::S_IFREG => open_entry_file(parent.as_raw_fd(), &last, root_dev, gid),
        _ => {}
    }
    Ok(())
}
