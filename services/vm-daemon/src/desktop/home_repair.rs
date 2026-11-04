//! Repair of an agent home whose files belong to an old uid or gid. An agent once changed uid
//! across VM resets, leaving files owned by a uid that no longer exists, and Chromium then failed
//! on its own profile. The uid map keeps uids stable now; this fixes homes damaged before that.
//!
//! The commands are chosen for safety, as the agent controls what is inside its home. `find`
//! without `-L` never follows a symlink, `chown -h` changes the link and never its target,
//! `-xdev` stays on the home's filesystem, and `-execdir` runs `chown` from inside the directory
//! that holds the file, so swapping a parent directory for a symlink mid-repair cannot send
//! root's `chown` elsewhere. Only owner and group change; no data is rewritten.
//!
//! Files with more than one hard link are deliberately not skipped. An agent sees the workspace
//! disk only through the bind mount of its own home (`ProtectHome=tmpfs` + `BindPaths`, see
//! `sandbox_props` in exec.rs), and `link()` across mounts fails with EXDEV, so it cannot link
//! in another agent's file. Skipping them would leave files the agent linked itself, such as
//! package caches, with the old owner, which is the bug this repair fixes.

use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::shared::run_ok;

impl DesktopManager {
    /// Gives every file of the user's home owned by another user or group back to the user. A
    /// clean home runs no `chown`. Once a home is known clean it is not scanned again while this
    /// daemon lives: a reset restarts the daemon, and an agent cannot give a file to another uid.
    pub(super) async fn repair_home(&self, user: &str) -> Result<(), DesktopError> {
        if self.clean_homes.lock().unwrap().contains(user) {
            return Ok(());
        }
        let home = self.home(user);
        let out = self.host.run(&find(&home, user, ["-print", "-quit"])).await;
        let out = out
            .map_err(DesktopError::from)
            .map_err(|e| failed(user, e))?;
        if !out.ok() {
            let (cmd, status) = ("find".to_string(), out.status);
            return Err(failed(user, DesktopError::CommandFailed { cmd, status }));
        }
        if !out.stdout.trim().is_empty() {
            let fix = find(
                &home,
                user,
                ["-execdir", "chown", "-h", &owner(user), "{}", "+"],
            );
            run_ok(self.host.as_ref(), &fix)
                .await
                .map_err(|e| failed(user, e))?;
            tracing::warn!(
                user,
                "home_repaired: files of another owner were given back"
            );
        }
        self.clean_homes.lock().unwrap().insert(user.into());
        Ok(())
    }
}

fn owner(user: &str) -> String {
    format!("{user}:{user}")
}

/// `find <home> -ignore_readdir_race -xdev ( ! -user <user> -o ! -group <user> ) <action>`.
/// `-ignore_readdir_race` keeps a file that vanishes mid-walk from failing a live desktop.
fn find<'a>(home: &'a str, user: &'a str, action: impl IntoIterator<Item = &'a str>) -> Cmd {
    let head = [
        home,
        "-ignore_readdir_race",
        "-xdev",
        "(",
        "!",
        "-user",
        user,
        "-o",
        "!",
        "-group",
        user,
        ")",
    ];
    Cmd::new("find", head.into_iter().chain(action))
}

fn failed(user: &str, error: DesktopError) -> DesktopError {
    tracing::error!(user, %error, "home_repair_failed: the desktop does not start");
    error
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::super::session_tests::{healthy_host, manager, req, USER};
    use crate::error::DesktopError;
    use crate::host::FakeHost;
    use crate::shared::VmKind;

    fn scan(home: &str) -> String {
        format!("find {home} -ignore_readdir_race -xdev ( ! -user {USER} -o ! -group {USER} ) -print -quit")
    }

    fn fix(home: &str) -> String {
        format!("find {home} -ignore_readdir_race -xdev ( ! -user {USER} -o ! -group {USER} ) -execdir chown -h {USER}:{USER} {{}} +")
    }

    fn count(host: &Arc<FakeHost>, prefix: &str) -> usize {
        host.lines()
            .iter()
            .filter(|l| l.starts_with(prefix))
            .count()
    }

    #[tokio::test]
    async fn a_clean_home_runs_no_chown_and_is_scanned_once() {
        let host = healthy_host();
        let m = manager(&host);
        let home = m.home(USER);
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        assert_eq!(count(&host, &scan(&home)), 1);
        assert_eq!(count(&host, "find "), 1, "{:#?}", host.lines());
    }

    #[tokio::test]
    async fn a_dirty_home_is_fixed_with_the_safe_chown_before_ensure_dirs() {
        let host = healthy_host();
        let m = manager(&host);
        let home = m.home(USER);
        host.reply(&scan(&home), 0, &format!("{home}/.cache\n"));
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        let lines = host.lines();
        let at = |l: &str| lines.iter().position(|x| x == l).unwrap();
        assert_eq!(at(&fix(&home)), at(&scan(&home)) + 1);
        assert!(at(&fix(&home)) < at(&format!("chown {USER}:{USER} {home}")));
        let line = &lines[at(&fix(&home))];
        let at_scan = scan(&home);
        for needed in ["-xdev", "-execdir", "chown -h"] {
            assert!(line.contains(needed), "{line}");
        }
        for l in [line.as_str(), at_scan.as_str()] {
            let (race, xdev) = (l.find("-ignore_readdir_race"), l.find("-xdev"));
            assert!(race.unwrap() < xdev.unwrap(), "{l}");
        }
        for banned in [" -L", " -R", "-exec ", "-follow"] {
            assert!(!line.contains(banned), "{line}");
        }
        m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
        assert_eq!(count(&host, "find "), 2, "no scan after a repair");
    }

    #[tokio::test]
    async fn a_failed_find_or_chown_stops_the_desktop_and_is_not_remembered() {
        for failing in [true, false] {
            let host = healthy_host();
            let m = manager(&host);
            let home = m.home(USER);
            if failing {
                host.reply(&scan(&home), 1, "");
            } else {
                host.reply(&scan(&home), 0, "x\n");
                host.reply(&fix(&home), 1, "");
            }
            let err = m.ensure(&req(VmKind::Isolated, false)).await.unwrap_err();
            assert!(matches!(err, DesktopError::CommandFailed { .. }));
            assert!(host.lines().iter().all(|l| !l.starts_with("systemd-run")));
            let before = count(&host, &scan(&home));
            let _ = m.ensure(&req(VmKind::Isolated, false)).await;
            assert_eq!(count(&host, &scan(&home)), before + 1, "scanned again");
        }
    }
}
