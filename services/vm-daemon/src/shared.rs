//! The `/shared` folder of a VM: one group-writable directory every agent user that may use it
//! can read and write, and no directory at all for agents that may not.
//!
//! - `/shared` is `root:shared`, mode `2770` (setgid, so files keep the group) with the default
//!   ACL `g::rwX`, so group access survives restrictive umasks of the creating process.
//! - Agent users are in group `shared` only on the shared VM, or on an isolated VM whose
//!   `shared_enabled` is true. On an isolated VM with `shared_enabled` false, `/shared` is
//!   removed (only if empty: user data is never deleted, and a non-empty `/shared` is left in
//!   place without failing the desktop). A kept `/shared` is logged with a warning and has its
//!   owner and mode (`root:shared`, `2770`) re-applied.

use crate::error::DesktopError;
use crate::host::{Cmd, Host};

/// Mount point of the shared folder.
pub const SHARED_PATH: &str = "/shared";
/// Group that owns the shared folder.
pub const SHARED_GROUP: &str = "shared";
/// Mode of the shared folder: setgid + `rwxrwx---`.
pub const SHARED_MODE: &str = "2770";
/// Default ACL entry that keeps group access on new files and directories.
pub const SHARED_DEFAULT_ACL: &str = "g::rwX";

/// Which VM the daemon runs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VmKind {
    /// The user's one shared VM.
    Shared,
    /// One isolated VM per agent.
    Isolated,
}

/// Whether agents on this VM may use `/shared`.
#[must_use]
pub fn allowed(kind: VmKind, shared_enabled: bool) -> bool {
    kind == VmKind::Shared || shared_enabled
}

pub(crate) async fn run_ok(host: &dyn Host, cmd: &Cmd) -> Result<(), DesktopError> {
    let out = host.run(cmd).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(DesktopError::CommandFailed {
            cmd: cmd.line(),
            status: out.status,
        })
    }
}

/// Makes `/shared` exist with the right owner, mode and ACL when `allowed`, and removes the
/// empty mount point when not (a directory holding files is kept). Idempotent.
pub async fn provision(host: &dyn Host, allowed: bool) -> Result<(), DesktopError> {
    if allowed {
        run_ok(host, &Cmd::new("groupadd", ["--force", SHARED_GROUP])).await?;
        run_ok(host, &Cmd::new("mkdir", ["-p", SHARED_PATH])).await?;
        run_ok(
            host,
            &Cmd::new("chown", [&format!("root:{SHARED_GROUP}"), SHARED_PATH]),
        )
        .await?;
        run_ok(host, &Cmd::new("chmod", [SHARED_MODE, SHARED_PATH])).await?;
        run_ok(
            host,
            &Cmd::new("setfacl", ["-d", "-m", SHARED_DEFAULT_ACL, SHARED_PATH]),
        )
        .await
    } else if host.exists(SHARED_PATH) {
        // A lazy unmount hides a volume mounted here; rmdir then refuses a non-empty directory.
        host.run(&Cmd::new("umount", ["--lazy", SHARED_PATH]))
            .await?;
        // rmdir refuses a directory that still holds files: that is the data-preserving outcome,
        // not an error, but it is worth a warning. The leftover directory must stay
        // `root:shared 2770` so an agent outside group `shared` cannot reach it; re-apply owner
        // and mode in case something changed them since it was provisioned.
        let removed = host.run(&Cmd::new("rmdir", [SHARED_PATH])).await?;
        if !removed.ok() && host.exists(SHARED_PATH) {
            tracing::warn!(
                path = SHARED_PATH,
                status = removed.status,
                "shared_not_removed: /shared could not be removed and is kept; re-applying owner and mode"
            );
            for cmd in [
                Cmd::new("chown", [&format!("root:{SHARED_GROUP}"), SHARED_PATH]),
                Cmd::new("chmod", [SHARED_MODE, SHARED_PATH]),
            ] {
                // Best effort: the desktop must not fail because a kept directory is locked down.
                if let Err(e) = run_ok(host, &cmd).await {
                    tracing::warn!(error = %e, "shared_reapply_failed: could not re-apply /shared owner or mode");
                }
            }
        }
        Ok(())
    } else {
        Ok(())
    }
}

/// Adds `user` to group `shared` when `allowed`, removes it otherwise. Idempotent.
pub async fn set_membership(
    host: &dyn Host,
    user: &str,
    allowed: bool,
) -> Result<(), DesktopError> {
    if allowed {
        run_ok(
            host,
            &Cmd::new("usermod", ["--append", "--groups", SHARED_GROUP, user]),
        )
        .await
    } else {
        // Fails when the user is not a member (or the group is absent): that is the goal state.
        host.run(&Cmd::new("gpasswd", ["--delete", user, SHARED_GROUP]))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::FakeHost;

    #[test]
    fn only_shared_vms_and_opted_in_isolated_vms_get_shared() {
        assert!(allowed(VmKind::Shared, false));
        assert!(allowed(VmKind::Shared, true));
        assert!(allowed(VmKind::Isolated, true));
        assert!(!allowed(VmKind::Isolated, false));
    }

    #[tokio::test]
    async fn provision_sets_owner_setgid_mode_and_default_acl() {
        let host = FakeHost::new();
        provision(&host, true).await.unwrap();
        assert_eq!(
            host.lines(),
            [
                "groupadd --force shared",
                "mkdir -p /shared",
                "chown root:shared /shared",
                "chmod 2770 /shared",
                "setfacl -d -m g::rwX /shared",
            ]
        );
    }

    #[tokio::test]
    async fn disabled_isolated_vm_removes_an_empty_shared_directory() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        provision(&host, false).await.unwrap();
        assert_eq!(host.lines(), ["umount --lazy /shared", "rmdir /shared"]);
    }

    #[tokio::test]
    async fn disabled_vm_without_shared_does_nothing() {
        let host = FakeHost::new();
        provision(&host, false).await.unwrap();
        assert_eq!(host.lines(), Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_shared_directory_holding_files_is_kept_and_is_not_an_error() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        host.reply("rmdir", 1, "");
        provision(&host, false).await.unwrap();
        assert_eq!(
            host.lines(),
            [
                "umount --lazy /shared",
                "rmdir /shared",
                "chown root:shared /shared",
                "chmod 2770 /shared"
            ]
        );
        // Provisioning again (the next EnsureDesktop) still deletes nothing.
        provision(&host, false).await.unwrap();
        assert!(host.lines().iter().all(|l| !l.contains("rm -")));
    }

    #[tokio::test]
    async fn a_failed_reapply_of_owner_and_mode_does_not_fail_provisioning() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        host.reply("rmdir", 1, "");
        host.reply("chown", 1, "");
        provision(&host, false).await.unwrap();
        assert!(host.lines().contains(&"chmod 2770 /shared".to_string()));
    }

    #[tokio::test]
    async fn a_successful_removal_does_not_reapply_owner_and_mode() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        provision(&host, false).await.unwrap();
        assert!(host.lines().iter().all(|l| !l.starts_with("ch")));
    }

    #[tokio::test]
    async fn re_enabling_sharing_after_a_kept_directory_reprovisions_it() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        host.reply("rmdir", 1, "");
        provision(&host, false).await.unwrap();
        provision(&host, true).await.unwrap();
        assert!(host.lines().contains(&"chmod 2770 /shared".to_string()));
    }

    #[tokio::test]
    async fn membership_follows_policy_and_tolerates_absent_membership() {
        let host = FakeHost::new();
        set_membership(&host, "agent-x", true).await.unwrap();
        host.reply("gpasswd", 3, "");
        set_membership(&host, "agent-x", false).await.unwrap();
        assert_eq!(
            host.lines(),
            [
                "usermod --append --groups shared agent-x",
                "gpasswd --delete agent-x shared"
            ]
        );
    }
}
