//! The agent's Linux user, its directories and the desktop session unit.

use std::path::Path;

use super::input::{service_name, slice_name};
use super::session::{DesktopManager, MAX_AGENT_UID, MIN_AGENT_UID};
use super::uid_map::{create_user, UidMap};
use crate::browser_trust;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::shared::run_ok;

/// XFCE helpers ignore SIGTERM; the session is throwaway, so systemd SIGKILLs the rest after this bound.
const DESKTOP_STOP_TIMEOUT_S: u32 = 10;

/// `mkdir -p -m 700` of `dirs` with the agent's own uid and gid. For every folder made inside one
/// the agent can write: there root never creates, chowns or chmods a path, because a symlink the
/// agent planted would redirect it.
pub(super) fn mkdir_as_agent(user: &str, dirs: impl IntoIterator<Item = String>) -> Cmd {
    let mut args = vec![format!("--reuid={user}"), format!("--regid={user}")];
    let fixed = [
        "--clear-groups",
        "--no-new-privs",
        "--",
        "mkdir",
        "-p",
        "-m",
        "700",
        "--",
    ];
    args.extend(fixed.map(String::from));
    args.extend(dirs);
    Cmd::new("setpriv", args)
}

impl DesktopManager {
    /// Creates the user if missing, with the uid the map holds for it across VM resets, and checks
    /// an existing user's uid against the agent range and the map. A new user's browsers trust
    /// the VM CA when it is installed; a failure there is logged and does not fail this call.
    pub(super) async fn ensure_user(&self, user: &str) -> Result<(), DesktopError> {
        let host = self.host.as_ref();
        let mut map = UidMap::load(&self.cfg.home_root)?;
        if let Some(u) = self.uid_of(user).await? {
            if !(MIN_AGENT_UID..=MAX_AGENT_UID).contains(&u) {
                return Err(DesktopError::Policy(format!(
                    "{user} has uid {u}, outside {MIN_AGENT_UID}..={MAX_AGENT_UID}"
                )));
            }
            return map.adopt(user, u);
        }
        let uid = map.uid_for_new_user(host, user).await?;
        create_user(host, user, &self.home(user), uid).await?;
        browser_trust::install_user(host, Path::new("/"), user, &self.home(user)).await;
        match self.uid_of(user).await? {
            Some(u) if u == uid => Ok(()),
            Some(u) => Err(DesktopError::Policy(format!(
                "{user} has uid {u}, not the mapped {uid}"
            ))),
            None => Err(DesktopError::Policy(format!("{user} was not created"))),
        }
    }

    async fn uid_of(&self, user: &str) -> Result<Option<u32>, DesktopError> {
        let out = self.host.run(&Cmd::new("id", ["-u", user])).await?;
        Ok(out.ok().then(|| out.stdout.trim().parse().ok()).flatten())
    }

    /// Home `0700`, Chromium profile, and the run directory for the VNC socket.
    pub(super) async fn ensure_dirs(&self, user: &str) -> Result<(), DesktopError> {
        let host = self.host.as_ref();
        let home = self.home(user);
        let owner = format!("{user}:{user}");
        run_ok(host, &Cmd::new("chown", [owner.as_str(), &home])).await?;
        run_ok(host, &Cmd::new("chmod", ["0700", &home])).await?;
        let dirs = [
            format!("{home}/.config"),
            format!("{home}/.config/chromium-profile"),
        ];
        run_ok(host, &mkdir_as_agent(user, dirs)).await?;
        // Agents may traverse the parent (to reach their own directory) but not list it.
        run_ok(
            host,
            &Cmd::new(
                "install",
                [
                    "-d",
                    "-m",
                    "0711",
                    "-o",
                    "root",
                    "-g",
                    "root",
                    &self.cfg.run_root,
                ],
            ),
        )
        .await?;
        run_ok(
            host,
            &Cmd::new(
                "install",
                [
                    "-d",
                    "-m",
                    "0700",
                    "-o",
                    user,
                    "-g",
                    user,
                    &self.run_dir(user),
                ],
            ),
        )
        .await
    }

    /// Starts the sandboxed Xvfb + x11vnc service in the agent's slice unless it already runs;
    /// returns whether it started it.
    pub(super) async fn start(
        &self,
        id: &str,
        user: &str,
        display: i32,
        shared: bool,
    ) -> Result<bool, DesktopError> {
        let host = self.host.as_ref();
        let unit = service_name(id);
        let active = host
            .run(&Cmd::new("systemctl", ["is-active", "--quiet", &unit]))
            .await?;
        if active.ok() {
            return Ok(false);
        }
        let socket = self.socket(user);
        // A stale socket from a crashed session would make x11vnc fail to bind.
        run_ok(host, &Cmd::new("rm", ["--force", &socket])).await?;
        run_ok(host, &self.systemd_run(id, user, display, shared)).await?;
        Ok(true)
    }

    /// The `systemd-run` invocation that starts the desktop. Public for the tests that pin
    /// its sandboxing properties.
    #[must_use]
    pub fn systemd_run(&self, id: &str, user: &str, display: i32, shared: bool) -> Cmd {
        let mut args: Vec<String> = vec![
            format!("--unit={}", service_name(id).trim_end_matches(".service")),
            format!("--slice={}", slice_name(id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            "--collect".into(),
            "--quiet".into(),
        ];
        let props = self.sandbox_props(user, shared).into_iter().chain([
            "Restart=on-failure".to_string(),
            format!("TimeoutStopSec={DESKTOP_STOP_TIMEOUT_S}"),
        ]);
        for p in props {
            args.push("--property".into());
            args.push(p);
        }
        args.extend([
            "--".into(),
            self.cfg.session_bin.clone(),
            display.to_string(),
            self.socket(user),
        ]);
        Cmd::new("systemd-run", args)
    }
}
