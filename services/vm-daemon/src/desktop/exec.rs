//! `exec` inputs and the `systemd-run` units: the exec unit and the desktop unit share one sandbox.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

use super::input::{service_name, slice_name, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::{DesktopManager, MAX_AGENT_UID, MIN_AGENT_UID};
use super::uid_map::{create_user, UidMap};
use crate::browser_trust;
use crate::error::DesktopError;
use crate::host::{Cmd, Limits};
use crate::netsetup::ip_allow_property;
use crate::shared::{self, run_ok};
use crate::transport::{Transport, EGRESS_PROXY_URL};
use crate::trust;

/// Longest `exec` command, in bytes.
pub const EXEC_COMMAND_MAX_BYTES: usize = 65_536;
/// Bytes of an `exec` command's stdout returned; the rest is dropped and marked truncated.
pub const EXEC_STDOUT_MAX_BYTES: usize = 64 * 1024;
/// Bytes of an `exec` command's stderr returned; the rest is dropped and marked truncated.
pub const EXEC_STDERR_MAX_BYTES: usize = 64 * 1024;
/// Seconds the `exec` unit's `RuntimeMaxSec` allows beyond the daemon's own timeout: a backstop
/// in case the daemon dies before it stops the unit.
pub(super) const EXEC_UNIT_GRACE_S: i64 = 5;
/// Where tools the agent installs for itself land, relative to its home; first on its `PATH`.
pub(super) const AGENT_BIN_DIR: &str = ".local/bin";
/// systemd's default `PATH` for units, which the units' own `Environment=PATH` would replace.
pub(super) const SYSTEMD_DEFAULT_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// The JSON result of an `exec`.
pub(super) fn exec_result(out: &crate::host::Limited) -> Vec<u8> {
    serde_json::json!({
        "exit_code": out.status,
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "stdout_truncated": out.stdout_truncated,
        "stderr_truncated": out.stderr_truncated,
        "timed_out": out.timed_out,
    })
    .to_string()
    .into_bytes()
}

impl DesktopManager {
    /// Runs `sh -c <command>` as the agent in a transient unit with the desktop's sandbox, in
    /// its home and on its display. At the timeout the `systemd-run` client's process group is
    /// killed and the unit is stopped, which kills everything the command started.
    pub(super) async fn exec(
        &self,
        id: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
    ) -> Result<InputOutput, DesktopError> {
        run_ok(self.host.as_ref(), &self.agent_slice_limits(id)).await?;
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let unit = format!("magnet-exec-{id}-{n}");
        let shared = self.shared_agents.lock().unwrap().contains(id);
        let cmd = self.exec_unit(id, &unit, display, command, timeout_s, shared);
        let limits = Limits {
            timeout: Duration::from_secs(timeout_s.unsigned_abs()),
            max_stdout: EXEC_STDOUT_MAX_BYTES,
            max_stderr: EXEC_STDERR_MAX_BYTES,
        };
        let out = self.host.run_limited(&cmd, &limits).await?;
        if out.timed_out {
            let unit = format!("{unit}.service");
            tracing::warn!(user = %user_name(id), unit, timeout_s, "exec timed out");
            let stop = Cmd::new("systemctl", ["stop", unit.as_str()]);
            if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
                tracing::error!(unit, error = %e, "cannot stop the timed-out exec unit");
            }
        }
        Ok(InputOutput {
            result: exec_result(&out),
            content_type: CONTENT_TYPE_JSON,
        })
    }

    /// The `systemd-run` invocation of one `exec`. Public for the tests that pin its sandbox.
    #[must_use]
    pub fn exec_unit(
        &self,
        id: &str,
        unit: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
        shared: bool,
    ) -> Cmd {
        let user = user_name(id);
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            "--collect".into(),
            "--quiet".into(),
            "--wait".into(),
            "--pipe".into(),
            format!("--working-directory={}", self.home(&user)),
        ];
        let props = self.sandbox_props(&user, shared).into_iter().chain([
            format!("RuntimeMaxSec={}", timeout_s + EXEC_UNIT_GRACE_S),
            format!("Environment=DISPLAY=:{display}"),
        ]);
        for p in props {
            args.push("--property".into());
            args.push(p);
        }
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), command.into()]);
        Cmd::new("systemd-run", args)
    }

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
        for dir in [
            format!("{home}/.config"),
            format!("{home}/.config/chromium-profile"),
        ] {
            run_ok(
                host,
                &Cmd::new(
                    "install",
                    ["-d", "-m", "0700", "-o", user, "-g", user, &dir],
                ),
            )
            .await?;
        }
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
        let props = self
            .sandbox_props(user, shared)
            .into_iter()
            .chain(["Restart=on-failure".to_string()]);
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

    /// Sandbox, limits and network rules shared by an agent's desktop unit and its `exec` units.
    pub(super) fn sandbox_props(&self, user: &str, shared: bool) -> Vec<String> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.sandbox_props_with(user, shared, ca_env)
    }

    /// [`Self::sandbox_props`] with the VM CA's environment (`ca_env`, empty when none).
    pub(super) fn sandbox_props_with(
        &self,
        user: &str,
        shared: bool,
        ca_env: Vec<String>,
    ) -> Vec<String> {
        let home = self.home(user);
        let run_dir = self.run_dir(user);
        let mut writable = format!("{home} {run_dir}");
        if shared {
            writable.push(' ');
            writable.push_str(shared::SHARED_PATH);
        }
        let props = [
            "NoNewPrivileges=yes".to_string(),
            "PrivateTmp=yes".to_string(),
            "PrivateDevices=yes".to_string(),
            "ProtectSystem=strict".to_string(),
            "ProtectHome=tmpfs".to_string(),
            format!("BindPaths={home}"),
            format!("ReadWritePaths={writable}"),
            "ProtectKernelTunables=yes".to_string(),
            "ProtectControlGroups=yes".to_string(),
            "RestrictSUIDSGID=yes".to_string(),
            self.address_families(),
            "UMask=0077".to_string(),
            format!("MemoryMax={}", self.cfg.memory_max),
            format!("CPUQuota={}", self.cfg.cpu_quota),
            format!("TasksMax={}", self.cfg.tasks_max),
            format!("Environment=HOME={home}"),
            format!("Environment=PATH={home}/{AGENT_BIN_DIR}:{SYSTEMD_DEFAULT_PATH}"),
            // The session script creates the cookie here; exec units connect with it.
            format!("Environment=XAUTHORITY={}", self.xauthority(user)),
        ];
        props
            .into_iter()
            .chain(self.network_props())
            .chain(ca_env)
            .collect()
    }

    /// `RestrictAddressFamilies` of the unit: IP families only where the egress relay exists.
    pub(super) fn address_families(&self) -> String {
        match self.cfg.transport {
            Transport::Tcp => "RestrictAddressFamilies=AF_UNIX".to_string(),
            Transport::Vsock => "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".to_string(),
        }
    }

    /// Network rules that apply on the vsock transport only. On tcp the guest has a NIC and the
    /// IP properties rely on cgroup-BPF, so desktops stay AF_UNIX-only instead.
    pub(super) fn network_props(&self) -> Vec<String> {
        if self.cfg.transport != Transport::Vsock {
            return Vec::new();
        }
        vec![
            // IP reaches loopback (the egress relay). Chromium is launched with
            // --proxy-server=http://127.0.0.1:3128 (agent-vm/open-browser) to reach it.
            "IPAddressDeny=any".to_string(),
            // Loopback plus the fake-IP pool, as one value made only of prefixes: in systemd 252
            // keywords like `localhost` are valid only as the whole value, so they cannot be mixed.
            ip_allow_property(),
            // Has no effect in the image: its systemd is built without BPF_FRAMEWORK, so this bind
            // rule is accepted and not enforced. What keeps a unit off 127.0.0.1:3128 is the port
            // floor the daemon sets at startup (`programs::raise_port_floor`), and the daemon
            // holding the port.
            "SocketBindDeny=any".to_string(),
            // Proxy env points at the relay (see above). NO_PROXY keeps loopback direct, so a test
            // server on 127.0.0.1 is not sent to the relay. Node 24+ ignores the proxy env unless
            // told to honour it.
            format!("Environment=HTTP_PROXY={EGRESS_PROXY_URL} HTTPS_PROXY={EGRESS_PROXY_URL} http_proxy={EGRESS_PROXY_URL} https_proxy={EGRESS_PROXY_URL} NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost NODE_USE_ENV_PROXY=1"),
        ]
    }
}
