//! Guest network setup for transparent egress: `lo` up, the fake-DNS pool routed locally on
//! `lo`, TCP to the pool `REDIRECT`ed to the transparent listener, and (best effort, where the
//! guest kernel has it) every non-loopback IPv6 packet rejected. Each step is idempotent:
//! `ip route replace`, `sysctl -w net.ipv4.conf.lo.accept_local=1` (the pool route is local, so
//! the kernel would otherwise drop the SYN-ACK arriving on `lo` from a pool source), and an
//! `iptables -C` check before each `-A`, so a daemon restart adds no duplicate rule. Commands run
//! as root through the [`Host`] seam, resolved through the daemon's PATH like every other host
//! command.

use std::fmt;
use std::time::Duration;

use crate::host::{Cmd, Host, Limited, Limits};

/// The fake-DNS address pool (`fakedns::POOL_NET`, `fakedns::POOL_LEN` addresses).
pub const POOL_CIDR: &str = "198.18.0.0/15";

/// The `IPAddressAllow=` unit property of every vsock unit: loopback (both families) and the
/// fake-DNS pool. The pool is allowed because a redirected connection's SYN-ACK comes back with a
/// pool source address. Every word is an IP prefix: in systemd 252 keywords such as `localhost`
/// are only recognised as the whole value, so a multi-word value must not use them.
#[must_use]
pub fn ip_allow_property() -> String {
    format!("IPAddressAllow=127.0.0.0/8 ::1/128 {POOL_CIDR}")
}
/// Loopback port the pool's TCP connections are redirected to (`transparent::TRANSPARENT_ADDR`).
pub const REDIRECT_PORT: &str = "3129";
/// Lets the kernel accept a packet on `lo` whose source is a local address (the pool route is
/// local). Without it the SYN-ACK of a redirected connection is dropped as a martian.
const LO_ACCEPT_LOCAL: &str = "net.ipv4.conf.lo.accept_local=1";
/// Longest wait for one setup command; a hung `iptables` must not hang the setup.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounds of each setup command; stderr is kept for the error.
const LIMITS: Limits = Limits {
    timeout: COMMAND_TIMEOUT,
    max_stdout: 1024,
    max_stderr: 1024,
};

/// A setup command that failed, by its command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupError {
    /// The failing command line.
    pub command: String,
    /// Why it failed: exit status, timeout or spawn error, and its stderr.
    pub reason: String,
}

impl fmt::Display for SetupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "`{}` failed: {}", self.command, self.reason)
    }
}

impl std::error::Error for SetupError {}

/// One rule a `-C` check / `-A` append pair works on.
struct Rule {
    program: &'static str,
    /// Arguments before the action (the table).
    table: &'static [&'static str],
    /// The chain and the rule itself.
    spec: &'static [&'static str],
    /// A failed append is logged and skipped instead of failing the setup.
    best_effort: bool,
}

/// The rules, in append order: loopback exempt from NAT, pool TCP redirected, IPv6 off-`lo`
/// rejected (filter table, best effort: the guest kernel may lack it).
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
    /// The rule with `action` (`-C` or `-A`).
    fn cmd(&self, action: &str) -> Cmd {
        let args = self.table.iter().chain([&action]).chain(self.spec);
        Cmd::new(self.program, args.copied())
    }
}

/// Applies the route and rules, stopping at the first failure of a required step; nothing is
/// rolled back. A failed append of a best-effort rule is logged and skipped.
///
/// # Errors
/// The first required command that could not run, exited non-zero or timed out, by its command
/// line.
pub async fn apply(host: &dyn Host) -> Result<(), SetupError> {
    run(host, &Cmd::new("ip", ["link", "set", "lo", "up"])).await?;
    // `src 127.0.0.1`: without it the kernel uses the pool address as source, and the SYN-ACK is lost.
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

/// Runs `cmd`, which must exit 0.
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
