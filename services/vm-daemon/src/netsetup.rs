use std::fmt;
use std::time::Duration;

use crate::host::{Cmd, Host, Limited, Limits};

pub const POOL_CIDR: &str = "198.18.0.0/15";

#[must_use]
pub fn ip_allow_property() -> String {
    format!("IPAddressAllow=127.0.0.0/8 ::1/128 {POOL_CIDR}")
}
pub const REDIRECT_PORT: &str = "3129";
const LO_ACCEPT_LOCAL: &str = "net.ipv4.conf.lo.accept_local=1";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const LIMITS: Limits = Limits {
    timeout: COMMAND_TIMEOUT,
    max_stdout: 1024,
    max_stderr: 1024,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupError {
    pub command: String,
    pub reason: String,
}

impl fmt::Display for SetupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "`{}` failed: {}", self.command, self.reason)
    }
}

impl std::error::Error for SetupError {}

struct Rule {
    program: &'static str,
    table: &'static [&'static str],
    spec: &'static [&'static str],
    best_effort: bool,
}

const RULES: [Rule; 3] = [
    Rule {
        program: "iptables",
        table: &["-t", "nat"],
        spec: &["OUTPUT", "-d", "127.0.0.0/8", "-j", "RETURN"],
        best_effort: false,
    },
    Rule {
        program: "iptables",
        table: &["-t", "nat"],
        spec: &[
            "OUTPUT",
            "-p",
            "tcp",
            "-d",
            POOL_CIDR,
            "-j",
            "REDIRECT",
            "--to-ports",
            REDIRECT_PORT,
        ],
        best_effort: false,
    },
    Rule {
        program: "ip6tables",
        table: &[],
        spec: &["OUTPUT", "!", "-o", "lo", "-j", "REJECT"],
        best_effort: true,
    },
];

impl Rule {
    fn cmd(&self, action: &str) -> Cmd {
        let args = self.table.iter().chain([&action]).chain(self.spec);
        Cmd::new(self.program, args.copied())
    }
}

pub async fn apply(host: &dyn Host) -> Result<(), SetupError> {
    run(host, &Cmd::new("ip", ["link", "set", "lo", "up"])).await?;
    let route = [
        "route",
        "replace",
        "local",
        POOL_CIDR,
        "dev",
        "lo",
        "src",
        "127.0.0.1",
    ];
    run(host, &Cmd::new("ip", route)).await?;
    run(host, &Cmd::new("sysctl", ["-w", LO_ACCEPT_LOCAL])).await?;
    for rule in &RULES {
        let present = host
            .run_limited(&rule.cmd("-C"), &LIMITS)
            .await
            .is_ok_and(|out| out.status == Some(0));
        if !present {
            match run(host, &rule.cmd("-A")).await {
                Err(e) if rule.best_effort => {
                    tracing::warn!(
                        command = %e.command,
                        reason = %e.reason,
                        "optional guest rule not applied: continuing without it"
                    );
                }
                result => result?,
            }
        }
    }
    Ok(())
}

async fn run(host: &dyn Host, cmd: &Cmd) -> Result<(), SetupError> {
    let failed = |reason: String| SetupError {
        command: cmd.line(),
        reason,
    };
    let out = host
        .run_limited(cmd, &LIMITS)
        .await
        .map_err(|e| failed(e.to_string()))?;
    match out {
        Limited {
            status: Some(0), ..
        } => Ok(()),
        Limited {
            timed_out: true, ..
        } => Err(failed(format!("timed out after {COMMAND_TIMEOUT:?}"))),
        Limited { status, stderr, .. } => Err(failed(format!(
            "exit status {status:?}: {}",
            String::from_utf8_lossy(&stderr).trim()
        ))),
    }
}
