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
//! - In disk mode (see [`crate::shared_disk`]) `/shared` is a bind mount of the disk's files
//!   directory, which carries that owner, mode and ACL. Removing `/shared` unmounts the bind and
//!   removes the mount point; the files stay on the disk. With the disk unavailable `/shared` is
//!   not provisioned at all.

use std::io;

use crate::error::DesktopError;
use crate::host::{Cmd, Host};
use crate::shared_disk::{is_files_bound, is_mounted, DiskMode, DISK_FILES, DISK_MOUNT};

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

/// Provisions `/shared` for the disk `mode`: [`provision`] in legacy mode; in disk mode a
/// bind of [`DISK_FILES`] at `/shared` when `allowed` (made once: `mountinfo` shows an existing
/// bind) and the same removal as legacy when not, which leaves the files on the disk.
///
/// # Errors
/// Fails closed when `allowed` and the disk is unavailable or not mounted: no `/shared` is made.
pub async fn provision_for(
    host: &dyn Host,
    allowed: bool,
    mode: &DiskMode,
    mountinfo: impl FnOnce() -> io::Result<String>,
) -> Result<(), DesktopError> {
    match (mode, allowed) {
        (DiskMode::Legacy, _) | (_, false) => provision(host, allowed).await,
        (DiskMode::Unavailable(why), true) => Err(DesktopError::Policy(format!(
            "shared disk unavailable, /shared not provisioned: {why}"
        ))),
        (DiskMode::Mounted, true) => bind_files(host, mountinfo).await,
    }
}

/// Binds [`DISK_FILES`] at `/shared` unless that bind is already there; refuses when the disk
/// is not mounted, so the bind never shows a directory of the system disk.
async fn bind_files(
    host: &dyn Host,
    mountinfo: impl FnOnce() -> io::Result<String>,
) -> Result<(), DesktopError> {
    let table = mountinfo().map_err(|e| {
        DesktopError::Policy(format!("cannot read the mount table for /shared: {e}"))
    })?;
    if !is_mounted(&table, DISK_MOUNT) {
        return Err(DesktopError::Policy(
            "shared disk not mounted, /shared not provisioned".into(),
        ));
    }
    if is_files_bound(&table, SHARED_PATH) {
        return Ok(());
    }
    run_ok(host, &Cmd::new("mkdir", ["-p", SHARED_PATH])).await?;
    run_ok(
        host,
        &Cmd::new("mount", ["--bind", DISK_FILES, SHARED_PATH]),
    )
    .await?;
    tracing::info!(path = SHARED_PATH, "shared disk files bound at /shared");
    Ok(())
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

    /// The shared disk mounted at its mount point (device 254:48).
    const DISK_LINE: &str =
        "36 25 254:48 / /var/lib/magnet/shared-disk rw,relatime shared:1 - ext4 /dev/vdd rw\n";
    /// The disk's files directory bound at `/shared`.
    const BIND_LINE: &str = "40 25 254:48 /files /shared rw,relatime shared:1 - ext4 /dev/vdd rw\n";
    const BIND_LINES: [&str; 2] = [
        "mkdir -p /shared",
        "mount --bind /var/lib/magnet/shared-disk/files /shared",
    ];

    fn table(text: &str) -> impl FnOnce() -> io::Result<String> {
        let text = text.to_string();
        move || Ok(text)
    }

    #[tokio::test]
    async fn disk_mode_binds_the_files_at_shared_once() {
        let host = FakeHost::new();
        provision_for(&host, true, &DiskMode::Mounted, table(DISK_LINE))
            .await
            .unwrap();
        assert_eq!(host.lines(), BIND_LINES);
        let bound = format!("{DISK_LINE}{BIND_LINE}");
        provision_for(&host, true, &DiskMode::Mounted, table(&bound))
            .await
            .unwrap();
        assert_eq!(host.lines(), BIND_LINES);
    }

    #[tokio::test]
    async fn disk_mode_off_unbinds_and_on_again_binds_again() {
        let host = FakeHost::new();
        host.add_path(SHARED_PATH);
        let bound = format!("{DISK_LINE}{BIND_LINE}");
        provision_for(&host, false, &DiskMode::Mounted, table(&bound))
            .await
            .unwrap();
        assert_eq!(host.lines(), ["umount --lazy /shared", "rmdir /shared"]);
        assert!(host.lines().iter().all(|l| !l.contains(DISK_FILES)));
        provision_for(&host, true, &DiskMode::Mounted, table(DISK_LINE))
            .await
            .unwrap();
        assert_eq!(host.lines()[2..], BIND_LINES);
    }

    #[tokio::test]
    async fn a_mount_at_shared_that_is_not_the_files_bind_is_bound_over() {
        let host = FakeHost::new();
        let other = "40 25 254:0 /srv /shared rw shared:1 - ext4 /dev/vda rw\n";
        provision_for(
            &host,
            true,
            &DiskMode::Mounted,
            table(&format!("{DISK_LINE}{other}")),
        )
        .await
        .unwrap();
        assert_eq!(host.lines(), BIND_LINES);
    }

    #[tokio::test]
    async fn disk_mode_without_the_disk_fails_closed_and_makes_no_shared() {
        for (mode, mounts) in [
            (DiskMode::Unavailable("no device".into()), DISK_LINE),
            (DiskMode::Mounted, ""),
        ] {
            let host = FakeHost::new();
            let err = provision_for(&host, true, &mode, table(mounts))
                .await
                .unwrap_err();
            assert!(matches!(err, DesktopError::Policy(_)), "{err}");
            assert_eq!(host.lines(), Vec::<String>::new());
        }
    }

    #[tokio::test]
    async fn legacy_mode_runs_the_legacy_commands() {
        let host = FakeHost::new();
        provision_for(&host, true, &DiskMode::Legacy, table(DISK_LINE))
            .await
            .unwrap();
        let legacy = FakeHost::new();
        provision(&legacy, true).await.unwrap();
        assert_eq!(host.lines(), legacy.lines());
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
