//! Per-VM network hook: a network namespace `mgn-<vm_id>` holding one tap device `tap0`.
//!
//! Only the plumbing Firecracker needs to attach `eth0`; no addresses, routes or firewall
//! rules. Every VM has its own namespace, so the tap name is constant and snapshots restore
//! unchanged.

use std::ffi::OsStr;
use std::path::PathBuf;

use sha2::{Digest, Sha256};

use super::layout::validate_vm_id;
use crate::driver::DriverError;

/// Tap device inside each VM's namespace.
pub const TAP: &str = "tap0";
/// Where `ip netns` keeps named namespaces.
const NETNS_DIR: &str = "/var/run/netns";

/// A list of argv vectors, run in order.
pub type Plan = Vec<Vec<String>>;

/// Name of the VM's network namespace: `mgn-<vm_id lowercased>`.
pub fn netns_name(vm_id: &str) -> Result<String, DriverError> {
    Ok(format!(
        "mgn-{}",
        validate_vm_id(vm_id)?.to_ascii_lowercase()
    ))
}

/// Path of the VM's network namespace, as the jailer's `--netns` takes it.
pub fn netns_path(vm_id: &str) -> Result<PathBuf, DriverError> {
    Ok(PathBuf::from(NETNS_DIR).join(netns_name(vm_id)?))
}

/// Commands that create the namespace and a tap owned by `uid` (the jailed Firecracker).
pub fn plan_up(vm_id: &str, uid: u32) -> Result<Plan, DriverError> {
    let ns = netns_name(vm_id)?;
    let argv = |args: &[&str]| args.iter().map(ToString::to_string).collect::<Vec<_>>();
    let uid = uid.to_string();
    Ok(vec![
        argv(&["ip", "netns", "add", &ns]),
        argv(&[
            "ip", "-n", &ns, "tuntap", "add", "dev", TAP, "mode", "tap", "user", &uid,
        ]),
        argv(&["ip", "-n", &ns, "link", "set", TAP, "up"]),
    ])
}

/// Commands that delete the namespace (and with it the tap).
pub fn plan_down(vm_id: &str) -> Result<Plan, DriverError> {
    Ok(vec![vec![
        "ip".into(),
        "netns".into(),
        "del".into(),
        netns_name(vm_id)?,
    ]])
}

/// Guest MAC of `eth0`: locally administered unicast (`02:`) plus five bytes of the SHA-256 of
/// the VM id, so it is stable across boots and restores.
#[must_use]
pub fn guest_mac(vm_id: &str) -> String {
    let digest = Sha256::digest(vm_id.as_bytes());
    let octets: Vec<String> = digest[..5].iter().map(|b| format!("{b:02x}")).collect();
    format!("02:{}", octets.join(":"))
}

/// Brings the VM's network up, replacing a namespace left behind by an earlier run.
pub async fn up(vm_id: &str, uid: u32) -> Result<(), DriverError> {
    down(vm_id).await?;
    run(&plan_up(vm_id, uid)?).await
}

/// Deletes the VM's namespace. `Ok` when there is none.
pub async fn down(vm_id: &str) -> Result<(), DriverError> {
    if !netns_path(vm_id)?.exists() {
        return Ok(());
    }
    run(&plan_down(vm_id)?).await
}

/// Blocking [`down`] for `Drop` paths; failures are logged, never returned.
pub fn down_blocking(vm_id: &str) {
    let plan = match netns_path(vm_id) {
        Ok(p) if p.exists() => plan_down(vm_id),
        Ok(_) => return,
        Err(e) => Err(e),
    };
    let result = plan.and_then(|plan| {
        plan.iter().try_for_each(|argv| {
            let out = std::process::Command::new(&argv[0])
                .args(&argv[1..])
                .output()
                .map_err(|e| DriverError::new(format!("{}: {e}", argv.join(" "))))?;
            check(argv, out.status, &out.stderr)
        })
    });
    if let Err(e) = result {
        tracing::warn!(error = %e, vm_id, "network teardown failed");
    }
}

/// Runs each argv of `plan` in order, stopping at the first failure.
pub async fn run(plan: &Plan) -> Result<(), DriverError> {
    for argv in plan {
        let (program, args) = argv
            .split_first()
            .ok_or_else(|| DriverError::new("empty command"))?;
        let out = tokio::process::Command::new(OsStr::new(program))
            .args(args)
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|e| DriverError::new(format!("{}: {e}", argv.join(" "))))?;
        check(argv, out.status, &out.stderr)?;
    }
    Ok(())
}

fn check(
    argv: &[String],
    status: std::process::ExitStatus,
    stderr: &[u8],
) -> Result<(), DriverError> {
    if status.success() {
        return Ok(());
    }
    Err(DriverError::new(format!(
        "{}: {status}: {}",
        argv.join(" "),
        String::from_utf8_lossy(stderr).trim()
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

    #[test]
    fn up_creates_a_namespace_with_a_user_owned_tap_and_nothing_else() {
        let ns = "mgn-01j9zk3q4r5s6t7v8w9xyzabcd";
        assert_eq!(netns_name(ID).unwrap(), ns);
        assert_eq!(
            netns_path(ID).unwrap(),
            PathBuf::from(format!("/var/run/netns/{ns}"))
        );
        let plan = plan_up(ID, 1234).unwrap();
        let joined: Vec<String> = plan.iter().map(|a| a.join(" ")).collect();
        assert_eq!(
            joined,
            [
                format!("ip netns add {ns}"),
                format!("ip -n {ns} tuntap add dev tap0 mode tap user 1234"),
                format!("ip -n {ns} link set tap0 up"),
            ]
        );
        assert!(!joined
            .iter()
            .any(|c| c.contains(" addr ") || c.contains(" route ") || c.contains("nft")));
        assert_eq!(plan_down(ID).unwrap(), vec![vec!["ip", "netns", "del", ns]]);
    }

    #[test]
    fn plans_refuse_unsafe_ids() {
        assert!(plan_up("x; rm -rf /", 0).is_err());
        assert!(plan_down("../../proc").is_err());
        assert!(netns_path("").is_err());
    }

    #[test]
    fn guest_macs_are_stable_local_unicast_and_distinct() {
        let mac = guest_mac(ID);
        assert_eq!(mac, guest_mac(ID));
        assert_eq!(mac.len(), 17);
        assert!(mac.starts_with("02:"));
        assert!(mac
            .split(':')
            .all(|o| o.len() == 2 && o.bytes().all(|b| b.is_ascii_hexdigit())));
        assert_ne!(mac, guest_mac("01J9ZK3Q4R5S6T7V8W9XYZABCE"));
    }

    #[tokio::test]
    async fn the_executor_runs_in_order_and_stops_at_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        let touch = |p: &std::path::Path| vec!["touch".to_string(), p.display().to_string()];
        run(&vec![vec!["true".into()], touch(&marker)])
            .await
            .unwrap();
        assert!(marker.exists());

        let after = dir.path().join("after");
        let err = run(&vec![vec!["false".into()], touch(&after)])
            .await
            .unwrap_err();
        assert!(err.message().starts_with("false: "), "{err}");
        assert!(!after.exists());
        assert!(run(&vec![vec![]]).await.is_err());
    }
}
