use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use super::layout::VmLayout;

pub const PROC: &str = "/proc";

#[derive(Debug, Clone, PartialEq, Eq)]
enum Mark {
    Root(u64, u64),
    ApiSock(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    proc: PathBuf,
    pid: u32,
    mark: Mark,
    start: u64,
}

impl Owner {
    pub fn of(proc: &Path, pid: u32, layout: &VmLayout) -> std::io::Result<Option<Self>> {
        let mark = if layout.jailed() {
            let Some((dev, ino)) = dev_ino(layout.root())? else {
                return Ok(None);
            };
            Mark::Root(dev, ino)
        } else {
            Mark::ApiSock(layout.api_socket())
        };
        let Some(start) = start_time(proc, pid)? else {
            return Ok(None);
        };
        let owner = Self {
            proc: proc.to_path_buf(),
            pid,
            mark,
            start,
        };
        Ok(owner.check()?.then_some(owner))
    }

    #[must_use]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[must_use]
    pub fn holds(&self) -> bool {
        self.check().unwrap_or(false)
    }

    #[must_use]
    pub fn gone(&self) -> bool {
        matches!(self.check(), Ok(false))
    }

    fn check(&self) -> std::io::Result<bool> {
        if start_time(&self.proc, self.pid)? != Some(self.start) {
            return Ok(false);
        }
        let dir = self.proc.join(self.pid.to_string());
        Ok(match &self.mark {
            Mark::Root(dev, ino) => dev_ino(&dir.join("root"))? == Some((*dev, *ino)),
            Mark::ApiSock(socket) => absent(std::fs::read(dir.join("cmdline")))?
                .is_some_and(|c| names_socket(&c, socket)),
        })
    }
}

fn absent<T>(result: std::io::Result<T>) -> std::io::Result<Option<T>> {
    match result {
        Ok(v) => Ok(Some(v)),
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => Ok(None),
        Err(e) => Err(e),
    }
}

fn dev_ino(path: &Path) -> std::io::Result<Option<(u64, u64)>> {
    Ok(absent(std::fs::metadata(path))?.map(|m| (m.dev(), m.ino())))
}

fn names_socket(cmdline: &[u8], socket: &Path) -> bool {
    let args: Vec<&[u8]> = cmdline.split(|b| *b == 0).collect();
    args.windows(2)
        .any(|w| w[0] == b"--api-sock" && w[1] == socket.as_os_str().as_bytes())
}

fn start_time(proc: &Path, pid: u32) -> std::io::Result<Option<u64>> {
    let path = proc.join(pid.to_string()).join("stat");
    let Some(stat) = absent(std::fs::read_to_string(&path))? else {
        return Ok(None);
    };
    let field = stat
        .rfind(')')
        .and_then(|i| stat[i + 1..].split_whitespace().nth(19))
        .and_then(|f| f.parse().ok());
    let malformed = || {
        let msg = format!("{}: malformed", path.display());
        std::io::Error::new(std::io::ErrorKind::InvalidData, msg)
    };
    field.map(Some).ok_or_else(malformed)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn fake_proc(proc: &Path, pid: u32, root: &Path, start: u64) {
        let dir = proc.join(pid.to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let link = dir.join("root");
        if link.symlink_metadata().is_ok() {
            std::fs::remove_file(&link).unwrap();
        }
        std::os::unix::fs::symlink(root, &link).unwrap();
        let fields = ["0"; 18].join(" ");
        let record = format!("{pid} (fire (cracker) S) S {fields} {start} 0 0\n");
        std::fs::write(dir.join("stat"), record).unwrap();
    }

    #[test]
    fn the_start_time_is_field_22_whatever_the_command_name() {
        let dir = tempfile::tempdir().unwrap();
        fake_proc(dir.path(), 42, Path::new("/"), 123_456);
        assert_eq!(start_time(dir.path(), 42).unwrap(), Some(123_456));
        assert_eq!(start_time(dir.path(), 43).unwrap(), None);
        let own = start_time(Path::new(PROC), std::process::id()).unwrap();
        assert!(own.is_some_and(|t| t > 0), "{own:?}");
    }

    #[test]
    fn only_a_missing_process_counts_as_gone() {
        let err = std::io::Error::from_raw_os_error;
        for gone in [libc::ENOENT, libc::ESRCH] {
            assert!(absent::<()>(Err(err(gone))).unwrap().is_none(), "{gone}");
        }
        for unknown in [libc::EACCES, libc::EPERM, libc::ELOOP] {
            assert!(absent::<()>(Err(err(unknown))).is_err(), "{unknown}");
        }
    }

    #[test]
    fn only_the_vms_own_socket_after_api_sock_marks_its_vmm() {
        let socket = Path::new("/state/firecracker/A/root/run/api.sock");
        let cmd = |args: &[&str]| args.join("\0").into_bytes();
        let ours = cmd(&[
            "firecracker",
            "--api-sock",
            "/state/firecracker/A/root/run/api.sock",
        ]);
        assert!(names_socket(&ours, socket));
        let other = cmd(&[
            "firecracker",
            "--api-sock",
            "/state/firecracker/B/root/run/api.sock",
        ]);
        assert!(!names_socket(&other, socket));
        assert!(!names_socket(&cmd(&["sleep", "60"]), socket));
        assert!(!names_socket(&cmd(&["--api-sock"]), socket));
    }

    #[test]
    fn a_process_pivoted_into_the_vm_root_is_its_vmm() {
        use std::io::BufRead;
        use std::process::{Command, Stdio};

        let env = super::super::archive::tests::env();
        let mut cfg = env.cfg.clone();
        cfg.jailer = Some(super::super::config::Jailer {
            bin: PathBuf::from("/bin/false"),
            uid: 1,
            gid: 1,
        });
        let layout = VmLayout::new(&cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        std::fs::create_dir_all(layout.root().join("oldroot")).unwrap();
        let script =
            r#"mount --bind "$1" "$1" && cd "$1" && pivot_root . oldroot && echo ready && read x"#;
        let spawned = Command::new("unshare")
            .args(["-Urm", "sh", "-c", script, "sh"])
            .arg(layout.root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        let Ok(mut child) = spawned else {
            eprintln!("skipped: no unshare");
            return;
        };
        let mut line = String::new();
        let out = child.stdout.take().unwrap();
        std::io::BufReader::new(out).read_line(&mut line).unwrap();
        if line.trim() != "ready" {
            eprintln!("skipped: unprivileged user namespaces unavailable");
            child.wait().unwrap();
            return;
        }
        let pid = child.id();
        let root = Path::new(PROC).join(pid.to_string()).join("root");
        assert_eq!(std::fs::read_link(root).unwrap(), Path::new("/"));
        let owner = Owner::of(Path::new(PROC), pid, &layout).unwrap();
        let unjailed = VmLayout::new(&env.cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        let not_ours = Owner::of(Path::new(PROC), std::process::id(), &layout).unwrap();
        drop(child.stdin.take());
        child.wait().unwrap();
        assert!(owner.is_some(), "the pivoted process is not identified");
        let unjailed = Owner::of(Path::new(PROC), pid, &unjailed).unwrap();
        assert!(not_ours.is_none() && unjailed.is_none());
    }
}
