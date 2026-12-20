use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

use super::exec_opts::{ExecMode, ExecOpts, ExecRequest};
use super::input::{bad_input, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::safe_mount::SafeRun;
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, Limits};
use crate::netsetup::ip_allow_property;
use crate::shared::{self, run_ok};
use crate::transport::{Transport, EGRESS_PROXY_URL};
use crate::trust;

pub const EXEC_COMMAND_MAX_BYTES: usize = 65_536;
pub const EXEC_STDOUT_MAX_BYTES: usize = 64 * 1024;
pub const EXEC_STDERR_MAX_BYTES: usize = 64 * 1024;
pub(super) const EXEC_UNIT_GRACE_S: i64 = 5;
pub(super) const AGENT_BIN_DIR: &str = ".local/bin";
pub(super) const SYSTEMD_DEFAULT_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

fn exec_json(out: &crate::host::Limited) -> serde_json::Value {
    serde_json::json!({
        "exit_code": out.status,
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "stdout_truncated": out.stdout_truncated,
        "stderr_truncated": out.stderr_truncated,
        "timed_out": out.timed_out,
    })
}

pub(super) fn exec_result(out: &crate::host::Limited) -> Vec<u8> {
    exec_json(out).to_string().into_bytes()
}

fn safe_exec_result(out: &crate::host::Limited, discarded: serde_json::Value) -> Vec<u8> {
    let mut json = exec_json(out);
    json["discarded_writes"] = discarded;
    json.to_string().into_bytes()
}

struct ExecRun<'a> {
    id: &'a str,
    unit: &'a str,
    display: i32,
    command: &'a str,
    timeout_s: i64,
}

impl DesktopManager {
    pub(super) async fn exec(
        &self,
        id: &str,
        display: i32,
        command: &str,
        timeout_s: i64,
        req: &ExecRequest,
    ) -> Result<InputOutput, DesktopError> {
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let unit = format!("magnet-exec-{id}-{n}");
        let (opts, safe_run) = self.exec_mode(id, &unit, req).await?;
        let run = ExecRun {
            id,
            unit: &unit,
            display,
            command,
            timeout_s,
        };
        let ran = self.run_exec_unit(&run, &opts).await;
        let result = match safe_run {
            Some(safe_run) => {
                let discarded = safe_run.finish(self).await;
                safe_exec_result(&ran?, discarded)
            }
            None => exec_result(&ran?),
        };
        Ok(InputOutput {
            result,
            content_type: CONTENT_TYPE_JSON,
        })
    }

    async fn exec_mode(
        &self,
        id: &str,
        unit: &str,
        req: &ExecRequest,
    ) -> Result<(ExecOpts, Option<SafeRun>), DesktopError> {
        let Some(cwd_rel) = req.cwd_rel.as_deref() else {
            return if req.safe || req.registries {
                Err(bad_input("malformed input arguments"))
            } else {
                Ok((
                    ExecOpts {
                        unattended: req.unattended,
                        ..ExecOpts::default()
                    },
                    None,
                ))
            };
        };
        let working_dir = Some(format!("{}/{cwd_rel}", self.home(&user_name(id))));
        let (mode, safe_run) = match (req.safe, req.registries) {
            (true, true) => return Err(bad_input("malformed input arguments")),
            (true, false) => self.safe_mode(id, cwd_rel, unit).await?,
            (false, true) => (self.registries_mode(id, cwd_rel).await?, None),
            (false, false) => (ExecMode::Plain, None),
        };
        let unattended = req.unattended;
        Ok((
            ExecOpts {
                working_dir,
                mode,
                unattended,
            },
            safe_run,
        ))
    }

    async fn safe_mode(
        &self,
        id: &str,
        cwd_rel: &str,
        unit: &str,
    ) -> Result<(ExecMode, Option<SafeRun>), DesktopError> {
        let scratch = self.prepare(id, cwd_rel).await?;
        let run = self.begin(id, cwd_rel, unit).await?;
        let props = run.props().into_iter().chain(scratch.props()).collect();
        Ok((ExecMode::Safe(props), Some(run)))
    }

    async fn registries_mode(&self, id: &str, cwd_rel: &str) -> Result<ExecMode, DesktopError> {
        if self.cfg.transport != Transport::Vsock {
            return Err(DesktopError::Policy(
                "registries need the vsock transport".into(),
            ));
        }
        let props = self.registries_props(id, cwd_rel).await?;
        Ok(ExecMode::Registries(props))
    }

    async fn run_exec_unit(
        &self,
        run: &ExecRun<'_>,
        opts: &ExecOpts,
    ) -> Result<crate::host::Limited, DesktopError> {
        let ExecRun { id, unit, .. } = *run;
        run_ok(self.host.as_ref(), &self.agent_slice_limits(id)).await?;
        let shared = self.shared_agents.lock().unwrap().contains(id);
        let (display, timeout_s) = (run.display, run.timeout_s);
        tracing::info!(
            user = %user_name(id),
            unit,
            unattended = opts.unattended,
            "exec unit starts"
        );
        let cmd = self.exec_unit_with(id, unit, display, run.command, timeout_s, shared, opts);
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
        Ok(out)
    }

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
        let opts = ExecOpts::default();
        self.exec_unit_with(id, unit, display, command, timeout_s, shared, &opts)
    }

    pub(super) fn sandbox_props(&self, user: &str, shared: bool) -> Vec<String> {
        let ca_env = trust::ca_env(Path::new("/"));
        self.sandbox_props_with(user, shared, ca_env)
    }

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
            format!("Environment=XAUTHORITY={}", self.xauthority(user)),
        ];
        props
            .into_iter()
            .chain(self.network_props())
            .chain(ca_env)
            .collect()
    }

    pub(super) fn address_families(&self) -> String {
        match self.cfg.transport {
            Transport::Tcp => "RestrictAddressFamilies=AF_UNIX".to_string(),
            Transport::Vsock => "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".to_string(),
        }
    }

    pub(super) fn network_props(&self) -> Vec<String> {
        if self.cfg.transport != Transport::Vsock {
            return Vec::new();
        }
        vec![
            "IPAddressDeny=any".to_string(),
            ip_allow_property(),
            "SocketBindDeny=any".to_string(),
            format!("Environment=HTTP_PROXY={EGRESS_PROXY_URL} HTTPS_PROXY={EGRESS_PROXY_URL} http_proxy={EGRESS_PROXY_URL} https_proxy={EGRESS_PROXY_URL} NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost NODE_USE_ENV_PROXY=1"),
        ]
    }
}
