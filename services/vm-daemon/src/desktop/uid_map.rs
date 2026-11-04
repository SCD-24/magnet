//! The map of agent Linux users to uids, on the workspace disk so that it outlives the fresh
//! rootfs of a VM reset: the homes stay on that disk, so an agent must get the uid that owns them.
//! Entries are never removed, so no uid is reused. Callers hold the manager lock.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use super::home_owners::home_owners;
use super::session::{MAX_AGENT_UID, MIN_AGENT_UID};
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Output};
use crate::shared::run_ok;

/// Name of the map in `home_root`. One `<user> <uid>` line per agent.
const MAP_FILE: &str = ".magnet-agent-uids";
/// Name of the file a new map is written to before it is renamed over [`MAP_FILE`].
const TEMP_FILE: &str = ".magnet-agent-uids.tmp";
/// Mode of the map: root only.
const MAP_MODE: u32 = 0o600;
/// Index of the numeric id in a `passwd` or `group` line.
const ID_FIELD: usize = 2;
/// `getent`'s exit status for a key it does not know.
const GETENT_NOT_FOUND: i32 = 2;
/// Login shell of an agent user.
const NOLOGIN: &str = "/usr/sbin/nologin";

type Outcome<T> = Result<T, DesktopError>;

/// The map as read from the workspace disk.
pub(super) struct UidMap {
    dir: PathBuf,
    uids: BTreeMap<String, u32>,
}

impl UidMap {
    /// Reads the map in `home_root`; a missing file is an empty map. A corrupt or unreadable map
    /// is an error, never a fallback to first-come uids.
    pub(super) fn load(home_root: &str) -> Outcome<Self> {
        let dir = PathBuf::from(home_root);
        let text = match fs::read_to_string(dir.join(MAP_FILE)) {
            Ok(text) => text,
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(io_error("read", &e)),
        };
        let uids = parse(&text).map_err(|reason| {
            tracing::error!(%reason, "uid_map_corrupt: no desktop starts until it is repaired");
            DesktopError::Policy(format!("the uid map is corrupt: {reason}"))
        })?;
        Ok(Self { dir, uids })
    }

    /// Checks a user that already exists with `uid` against the map; without an entry (the daemon
    /// was upgraded on a running VM) records `uid`, unless another agent's entry holds it.
    pub(super) fn adopt(&mut self, user: &str, uid: u32) -> Outcome<()> {
        if self.uids.get(user) == Some(&uid) {
            return Ok(());
        }
        if self.uids.contains_key(user) || self.uids.values().any(|&held| held == uid) {
            return Err(DesktopError::Policy(format!(
                "{user} uid {uid} contradicts the uid map"
            )));
        }
        self.record(user, uid)
    }

    /// The uid to create `user` with: its entry, else the next one free in the map, `passwd` and
    /// as an owner under `home_root`; it is recorded before the user exists.
    pub(super) async fn uid_for_new_user(&mut self, host: &dyn Host, user: &str) -> Outcome<u32> {
        if let Some(&uid) = self.uids.get(user) {
            return Ok(uid);
        }
        let mut taken = passwd_uids(host).await?;
        taken.extend(self.uids.values().copied());
        taken.extend(home_owners(&self.dir.to_string_lossy()).await?);
        let free = (MIN_AGENT_UID..=MAX_AGENT_UID).find(|uid| !taken.contains(uid));
        let uid = free.ok_or_else(|| DesktopError::Policy(format!("no free uid for {user}")))?;
        self.record(user, uid)?;
        Ok(uid)
    }

    fn record(&mut self, user: &str, uid: u32) -> Outcome<()> {
        self.uids.insert(user.to_string(), uid);
        let lines = self.uids.iter().map(|(u, id)| format!("{u} {id}\n"));
        write_atomically(&self.dir, &lines.collect::<String>())
            .map_err(|e| io_error("write", &e))?;
        tracing::info!(user, uid, "uid_map_recorded");
        Ok(())
    }
}

/// Creates `user` and its group, both with id `uid`. A group left by an earlier attempt that
/// failed at `useradd` is reused; one with another gid is refused.
pub(super) async fn create_user(host: &dyn Host, user: &str, home: &str, uid: u32) -> Outcome<()> {
    let id = uid.to_string();
    if !group_exists(host, user, uid).await? {
        run_ok(host, &Cmd::new("groupadd", ["--gid", &id, user])).await?;
    }
    let account = ["--create-home", "--home-dir", home, "--shell", NOLOGIN];
    let ids = ["--uid", &id, "--gid", &id, user];
    run_ok(host, &Cmd::new("useradd", account.into_iter().chain(ids))).await
}

/// Runs `getent` with `args`; any exit but success or an unknown key is an error.
async fn getent(host: &dyn Host, args: &[&str]) -> Outcome<Output> {
    let cmd = Cmd::new("getent", args.iter().copied());
    let out = host.run(&cmd).await?;
    if out.ok() || out.status == GETENT_NOT_FOUND {
        return Ok(out);
    }
    let (cmd, status) = (cmd.line(), out.status);
    Err(DesktopError::CommandFailed { cmd, status })
}

async fn group_exists(host: &dyn Host, group: &str, gid: u32) -> Outcome<bool> {
    let out = getent(host, &["group", group]).await?;
    if !out.ok() {
        return Ok(false);
    }
    let found = out.stdout.trim().split(':').nth(ID_FIELD);
    if found.and_then(|g| g.parse::<u32>().ok()) == Some(gid) {
        return Ok(true);
    }
    Err(DesktopError::Policy(format!(
        "group {group} has no gid {gid}"
    )))
}

/// Every uid in `passwd`. A line that cannot be read could hide a uid, so it is an error.
async fn passwd_uids(host: &dyn Host) -> Outcome<HashSet<u32>> {
    let out = getent(host, &["passwd"]).await?;
    if !out.ok() {
        return Err(DesktopError::Policy("passwd cannot be listed".into()));
    }
    let uid = |line: &str| line.split(':').nth(ID_FIELD)?.parse().ok();
    let unreadable = || DesktopError::Policy("passwd has an unreadable line".into());
    out.stdout
        .lines()
        .map(|line| uid(line).ok_or_else(unreadable))
        .collect()
}

fn parse(text: &str) -> Result<BTreeMap<String, u32>, String> {
    let (mut uids, mut held) = (BTreeMap::new(), HashSet::new());
    for (n, line) in (1..).zip(text.lines()) {
        let (user, uid) =
            parse_line(line).ok_or_else(|| format!("line {n} is malformed or out of range"))?;
        if uids.insert(user.to_string(), uid).is_some() || !held.insert(uid) {
            return Err(format!("line {n} repeats a user or a uid"));
        }
    }
    Ok(uids)
}

fn parse_line(line: &str) -> Option<(&str, u32)> {
    let (user, uid) = line.split_once(' ')?;
    let uid = uid.parse().ok()?;
    let valid = (MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) && !user.is_empty();
    (valid && !user.contains(char::is_whitespace)).then_some((user, uid))
}

/// Replaces the map with `text`: a crash leaves the old map or the new one, never a partial one.
fn write_atomically(dir: &Path, text: &str) -> io::Result<()> {
    let temp = dir.join(TEMP_FILE);
    // A crash may have left one; `create_new` then also refuses anything that replaced it.
    let _ = fs::remove_file(&temp);
    write_temp(&temp, text)
        .and_then(|()| fs::rename(&temp, dir.join(MAP_FILE)))
        .and_then(|()| File::open(dir)?.sync_all())
}

fn write_temp(temp: &Path, text: &str) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true).mode(MAP_MODE);
    let mut file = options.open(temp)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

fn io_error(action: &str, e: &io::Error) -> DesktopError {
    tracing::error!(action, error = %e, "uid_map_io_failed");
    DesktopError::Host(HostError(format!("cannot {action} the uid map: {e}")))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    use async_trait::async_trait;

    use super::super::session::{DesktopConfig, DesktopManager};
    use super::super::session_tests::USER;
    use super::*;
    use crate::host::{FakeHost, Limited, Limits};

    const A: &str = USER;
    const B: &str = "agent-01arz3ndektsv4rrffq69g5fax";

    /// A scripted host on which `useradd --uid` makes the user's `id -u` answer that uid.
    #[derive(Default)]
    struct VmHost(FakeHost);

    #[async_trait]
    impl Host for VmHost {
        async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
            if cmd.program == "useradd" {
                let at = cmd.args.iter().position(|a| a == "--uid").expect("--uid");
                let (uid, user) = (&cmd.args[at + 1], cmd.args.last().unwrap());
                self.0
                    .reply(&format!("id -u {user}"), 0, &format!("{uid}\n"));
            }
            self.0.run(cmd).await
        }

        async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
            self.0.run_limited(cmd, limits).await
        }

        fn exists(&self, path: &str) -> bool {
            self.0.exists(path)
        }
    }

    struct Vm {
        host: Arc<VmHost>,
        home: tempfile::TempDir,
    }

    impl Vm {
        /// A VM with no agent accounts whose map holds `map`; `None` means no map file.
        fn new(map: Option<&str>) -> Self {
            let home = tempfile::tempdir().unwrap();
            if let Some(text) = map {
                fs::write(home.path().join(MAP_FILE), text).unwrap();
            }
            let host = Arc::new(VmHost::default());
            host.0.reply("id -u", 1, "");
            host.0.reply("getent group", GETENT_NOT_FOUND, "");
            Self { host, home }
        }

        async fn ensure(&self, user: &str) -> Outcome<()> {
            let cfg = DesktopConfig {
                home_root: self.home.path().to_str().unwrap().into(),
                ..DesktopConfig::default()
            };
            let manager = DesktopManager::new(self.host.clone(), cfg);
            manager.ensure_user(user).await
        }

        fn reply(&self, prefix: &str, status: i32, stdout: &str) {
            self.host.0.reply(prefix, status, stdout);
        }

        fn ran(&self, program: &str) -> Vec<String> {
            let mut lines = self.host.0.lines();
            lines.retain(|l| l.starts_with(&format!("{program} ")));
            lines
        }

        /// The newest `useradd` of `user` gave it `id` as both uid and gid.
        fn assert_created(&self, user: &str, id: u32) {
            let lines = self.ran("useradd");
            let line = lines.iter().rfind(|l| l.ends_with(user)).expect("useradd");
            assert!(
                line.ends_with(&format!("--uid {id} --gid {id} {user}")),
                "{line}"
            );
        }

        fn map_text(&self) -> Option<String> {
            fs::read_to_string(self.home.path().join(MAP_FILE)).ok()
        }

        /// `ensure_user` of `A` is a policy violation that creates nothing and leaves the map.
        async fn refuses(&self) {
            let before = self.map_text();
            let err = self.ensure(A).await.unwrap_err();
            assert!(matches!(err, DesktopError::Policy(_)), "{err}");
            assert!(self.ran("groupadd").is_empty() && self.ran("useradd").is_empty());
            assert_eq!(self.map_text(), before);
        }
    }

    #[tokio::test]
    async fn an_agent_keeps_its_uid_and_gid_across_a_reset_in_any_start_order() {
        let vm = Vm::new(None);
        vm.ensure(A).await.unwrap();
        vm.ensure(B).await.unwrap();
        vm.assert_created(A, 20000);
        vm.assert_created(B, 20001);

        // A fresh rootfs: the users are gone, the map on the workspace disk is not.
        for user in [A, B] {
            vm.reply(&format!("id -u {user}"), 1, "");
        }
        vm.ensure(B).await.unwrap();
        vm.ensure(A).await.unwrap();
        vm.assert_created(A, 20000);
        vm.assert_created(B, 20001);
        assert!(vm.ran("groupadd")[3].ends_with(&format!("--gid 20000 {A}")));
    }

    #[tokio::test]
    async fn the_next_uid_skips_map_entries_whose_user_is_gone_and_unrelated_passwd_entries() {
        let vm = Vm::new(Some(&format!("{A} 20000\n")));
        vm.reply("getent passwd", 0, "svc:x:20001:20001::/:/bin/sh\n");
        vm.ensure(B).await.unwrap();
        vm.assert_created(B, 20002);
        assert_eq!(vm.map_text(), Some(format!("{A} 20000\n{B} 20002\n")));
    }

    #[tokio::test]
    async fn a_corrupt_map_is_refused_before_any_command() {
        for text in [
            format!("{A}\n"),
            format!("{A} 20000 extra\n"),
            " 20000\n".to_string(),
            format!("{A} {}\n", MAX_AGENT_UID + 1),
            format!("{A} {}\n", MIN_AGENT_UID - 1),
            format!("{A} 20000\n{A} 20001\n"),
            format!("{A} 20000\n{B} 20000\n"),
        ] {
            let vm = Vm::new(Some(&text));
            vm.refuses().await;
            assert_eq!(vm.host.0.lines(), Vec::<String>::new(), "{text:?}");
        }
    }

    #[tokio::test]
    async fn an_unreadable_map_is_refused_before_any_command() {
        let vm = Vm::new(None);
        fs::create_dir(vm.home.path().join(MAP_FILE)).unwrap();
        let err = vm.ensure(A).await.unwrap_err();
        assert!(matches!(err, DesktopError::Host(_)), "{err}");
        assert_eq!(vm.host.0.lines(), Vec::<String>::new());
    }

    #[tokio::test]
    async fn no_uid_is_allocated_from_a_full_range_or_an_unusable_passwd() {
        let all = (MIN_AGENT_UID..=MAX_AGENT_UID).map(|u| format!("s{u}:x:{u}:{u}::/:/\n"));
        for passwd in [all.collect::<String>(), "garbled\n".to_string()] {
            let vm = Vm::new(None);
            vm.reply("getent passwd", 0, &passwd);
            vm.refuses().await;
        }
        let vm = Vm::new(None);
        vm.reply("getent passwd", 1, "");
        let err = vm.ensure(A).await.unwrap_err();
        assert!(matches!(err, DesktopError::CommandFailed { .. }), "{err}");
        assert_eq!((vm.ran("useradd"), vm.map_text()), (Vec::new(), None));
    }

    #[tokio::test]
    async fn an_existing_user_the_map_or_the_range_rejects_is_refused() {
        for (map, uid) in [
            (None, MIN_AGENT_UID - 1),
            (Some(format!("{B} 20005\n")), 20005),
            (Some(format!("{A} 20005\n")), 20006),
        ] {
            let vm = Vm::new(map.as_deref());
            vm.reply(&format!("id -u {A}"), 0, &format!("{uid}\n"));
            vm.refuses().await;
        }
    }

    #[tokio::test]
    async fn a_group_left_by_a_failed_create_is_reused_only_with_the_right_gid() {
        let map = format!("{A} 20005\n");
        let vm = Vm::new(Some(&map));
        vm.reply("getent group", 0, &format!("{A}:x:20005:\n"));
        vm.ensure(A).await.unwrap();
        assert_eq!(vm.ran("groupadd"), Vec::<String>::new());
        vm.assert_created(A, 20005);

        let vm = Vm::new(Some(&map));
        vm.reply("getent group", 0, &format!("{A}:x:20006:\n"));
        vm.refuses().await;
    }

    #[tokio::test]
    async fn an_existing_user_is_recorded_0600_with_its_uid_and_no_temp_file_stays() {
        let vm = Vm::new(None);
        // A crash between creating and renaming the temp file must not block the next write.
        fs::write(vm.home.path().join(TEMP_FILE), "stale").unwrap();
        vm.reply(&format!("id -u {A}"), 0, "20005\n");
        vm.ensure(A).await.unwrap();
        assert_eq!(vm.map_text(), Some(format!("{A} 20005\n")));
        let meta = fs::metadata(vm.home.path().join(MAP_FILE)).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, MAP_MODE);
        assert_eq!(
            fs::read_dir(vm.home.path()).unwrap().count(),
            1,
            "only the map"
        );
    }
}
