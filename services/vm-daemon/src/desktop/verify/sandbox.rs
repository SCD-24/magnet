//! The sandbox every verify unit shares: the fixed systemd properties, the address families a
//! unit may open, the paths no unit may read and the fixed environment of git and npm.

/// The sandbox of every verify unit: the agent sandbox list, a private `/tmp` and no home at all
/// (the run's folders are bound per unit).
pub(crate) const SANDBOX: [&str; 9] = [
    "NoNewPrivileges=yes",
    "PrivateDevices=yes",
    "ProtectSystem=strict",
    "ProtectKernelTunables=yes",
    "ProtectControlGroups=yes",
    "RestrictSUIDSGID=yes",
    "UMask=0077",
    "PrivateTmp=yes",
    "ProtectHome=tmpfs",
];
/// What no verify unit may read, whatever capability it holds: the daemon's keys and state and
/// the password hashes.
pub(crate) const HIDDEN: &str = "InaccessiblePaths=-/etc/magnet -/var/lib/magnet -/etc/shadow";
/// Keeps git from the system configuration and from any user one.
pub(crate) const GIT_ENV: &str = "Environment=GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";
/// Keeps npm from the audit and funding requests, which the registries path does not allow.
pub(crate) const NPM_QUIET_ENV: &str = "Environment=npm_config_audit=false npm_config_fund=false";

/// `RestrictAddressFamilies` of a verify unit: local sockets only, and IP as well for the
/// setup, which reaches the registries. No unit may open a vsock socket to the host.
#[must_use]
pub(crate) fn families(setup: bool) -> &'static str {
    if setup {
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"
    } else {
        "RestrictAddressFamilies=AF_UNIX"
    }
}

#[cfg(test)]
#[path = "../verify_sandbox_tests.rs"]
mod tests;
