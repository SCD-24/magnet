//! Per-VM network hook: an empty network namespace `mgn-<vm_id>` the jailed VMM runs in.
//!
//! The namespace holds no device (not even a tap): the VMM process itself can reach nothing
//! over IP, and the guest has no network interface at all. Its only ways out are the vsock
//! ports of [`super::vsock`], relayed by the runtime in the host namespace.

use std::ffi::OsStr;
use std::path::PathBuf;

use super::layout::validate_vm_id;
use crate::driver::DriverError;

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

/// Commands that create the empty namespace.
pub fn plan_up(vm_id: &str) -> Result<Plan, DriverError> {
    Ok(vec![vec![
        "ip".into(),
        "netns".into(),
        "add".into(),
        netns_name(vm_id)?,
    ]])
}

/// Commands that delete the namespace.
pub fn plan_down(vm_id: &str) -> Result<Plan, DriverError> {
    Ok(vec![vec![
        "ip".into(),
        "netns".into(),
        "del".into(),
        netns_name(vm_id)?,
    ]])
}

/// Creates the VM's namespace, replacing one left behind by an earlier run.
pub async fn up(vm_id: &str) -> Result<(), DriverError> {
    down(vm_id).await?;
    run(&plan_up(vm_id)?).await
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

    /// The namespace is created empty: one command, no device, address, route or rule.
    #[test]
    fn up_creates_an_empty_namespace_and_nothing_else() {
        let ns = "mgn-01j9zk3q4r5s6t7v8w9xyzabcd";
        assert_eq!(netns_name(ID).unwrap(), ns);
        assert_eq!(
            netns_path(ID).unwrap(),
            PathBuf::from(format!("/var/run/netns/{ns}"))
        );
        assert_eq!(plan_up(ID).unwrap(), vec![vec!["ip", "netns", "add", ns]]);
        assert_eq!(plan_down(ID).unwrap(), vec![vec!["ip", "netns", "del", ns]]);
    }

    #[test]
    fn plans_refuse_unsafe_ids() {
        assert!(plan_up("x; rm -rf /").is_err());
        assert!(plan_down("../../proc").is_err());
        assert!(netns_path("").is_err());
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
