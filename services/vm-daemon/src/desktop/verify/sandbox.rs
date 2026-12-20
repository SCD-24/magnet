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
pub(crate) const HIDDEN: &str = "InaccessiblePaths=-/etc/magnet -/var/lib/magnet -/etc/shadow";
pub(crate) const GIT_ENV: &str = "Environment=GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";
pub(crate) const NPM_QUIET_ENV: &str = "Environment=npm_config_audit=false npm_config_fund=false";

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
