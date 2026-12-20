use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::InstalledDeb;
use tokio::sync::OwnedMutexGuard;
use tokio::task::JoinError;

use super::exec::{exec_result, EXEC_STDERR_MAX_BYTES, EXEC_STDOUT_MAX_BYTES, EXEC_UNIT_GRACE_S};
use super::input::{slice_name, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limited, Limits};
use crate::pkg_change;
use crate::shared::run_ok;
use crate::trust;

const ROOT_ID: u32 = 0;
pub(super) const ROOT_HOME: &str = "/root";
pub(super) const STRIP_SUID_ARGS: &[&str] = &[
    "/", "-xdev", "-type", "f", "(", "-perm", "-4000", "-o", "-perm", "-2000", ")", "-exec",
    "chmod", "a-s", "{}", "+",
];

struct RootRun {
    host: Arc<dyn Host>,
    unit: String,
    cmd: Cmd,
    limits: Limits,
    home: PathBuf,
    debs: Vec<PathBuf>,
}

impl DesktopManager {
    pub(super) async fn exec_root(
        &self,
        id: &str,
        command: &str,
        timeout_s: i64,
    ) -> Result<(InputOutput, Vec<InstalledDeb>), DesktopError> {
        let Ok(running) = Arc::clone(&self.installer.running).try_lock_owned() else {
            tracing::warn!(user = %user_name(id), "exec_root refused: a root run is in progress");
            return Err(DesktopError::InstallRunning);
        };
        run_ok(self.host.as_ref(), &self.agent_slice_limits(id)).await?;
        let task = tokio::spawn(self.root_run(id, command, timeout_s).guarded(running));
        task.await.unwrap_or_else(|e| Err(task_failed(&e)))
    }

    fn root_run(&self, id: &str, command: &str, timeout_s: i64) -> RootRun {
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let unit = format!("magnet-execroot-{id}-{n}");
        let ca_env = trust::ca_env(Path::new("/"));
        let home = PathBuf::from(self.home(&user_name(id)));
        RootRun {
            debs: pkg_change::deb_candidates(command, &home),
            home,
            host: Arc::clone(&self.host),
            cmd: self.exec_root_unit(id, &unit, command, timeout_s, &ca_env),
            unit,
            limits: Limits {
                timeout: Duration::from_secs(timeout_s.unsigned_abs()),
                max_stdout: EXEC_STDOUT_MAX_BYTES,
                max_stderr: EXEC_STDERR_MAX_BYTES,
            },
        }
    }

    pub(super) fn exec_root_unit(
        &self,
        id: &str,
        unit: &str,
        command: &str,
        timeout_s: i64,
        ca_env: &[String],
    ) -> Cmd {
        let mut args: Vec<String> = vec![
            format!("--unit={unit}"),
            format!("--slice={}", slice_name(id)),
            format!("--uid={ROOT_ID}"),
            format!("--gid={ROOT_ID}"),
            "--collect".into(),
            "--quiet".into(),
            "--wait".into(),
            "--pipe".into(),
            format!("--working-directory={}", self.home(&user_name(id))),
        ];
        let props = self
            .root_props(timeout_s)
            .into_iter()
            .chain(ca_env.to_vec());
        for p in props {
            args.push("--property".into());
            args.push(p);
        }
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), command.into()]);
        Cmd::new("systemd-run", args)
    }

    fn root_props(&self, timeout_s: i64) -> Vec<String> {
        let props = [
            self.address_families(),
            format!("MemoryMax={}", self.cfg.memory_max),
            format!("CPUQuota={}", self.cfg.cpu_quota),
            format!("TasksMax={}", self.cfg.tasks_max),
            format!("RuntimeMaxSec={}", timeout_s + EXEC_UNIT_GRACE_S),
            format!("Environment=HOME={ROOT_HOME}"),
        ];
        props.into_iter().chain(self.network_props()).collect()
    }
}

impl RootRun {
    async fn guarded(
        self,
        running: OwnedMutexGuard<()>,
    ) -> Result<(InputOutput, Vec<InstalledDeb>), DesktopError> {
        let prepared = pkg_change::prepare(&self.host, &self.debs, &self.home).await;
        let out = self.run().await;
        let clean = matches!(&out, Ok(o) if o.status == Some(0) && !o.timed_out);
        let debs = pkg_change::finish(&self.host, prepared, clean).await;
        let stripped = strip_suid(self.host.as_ref()).await;
        drop(running);
        let out = out?;
        stripped?;
        let output = InputOutput {
            result: exec_result(&out),
            content_type: CONTENT_TYPE_JSON,
        };
        Ok((output, debs))
    }

    async fn run(&self) -> Result<Limited, DesktopError> {
        let out = self.host.run_limited(&self.cmd, &self.limits).await?;
        if out.timed_out {
            let unit = format!("{}.service", self.unit);
            tracing::warn!(unit, "exec_root timed out");
            let stop = Cmd::new("systemctl", ["stop", unit.as_str()]);
            if let Err(e) = run_ok(self.host.as_ref(), &stop).await {
                tracing::error!(unit, error = %e, "cannot stop the timed-out exec_root unit");
            }
        }
        Ok(out)
    }
}

fn task_failed(e: &JoinError) -> DesktopError {
    tracing::error!(error = %e, "exec_root task failed");
    DesktopError::Host(HostError(format!("exec_root task failed: {e}")))
}

async fn strip_suid(host: &dyn Host) -> Result<(), DesktopError> {
    let strip = run_ok(host, &Cmd::new("find", STRIP_SUID_ARGS.iter().copied())).await;
    if let Err(e) = &strip {
        tracing::error!(error = %e, "cannot strip setuid/setgid bits after exec_root");
    }
    strip
}
