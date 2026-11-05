//! Proof on the built image that a bigger guest gets bigger limits. The LARGE VM (see
//! `scripts/agent-vm-test.sh`) is a container of [`LARGE_MEMORY_MIB`], so half of it is above both
//! default ceilings. Its CPU count depends on the host, and the raised CPU rule is proved here only
//! on a host with 8 CPUs: elsewhere LARGE has 2 and the unit tests in `limits_tests.rs` hold it.

use super::*;

/// The memory the script gives the LARGE VM.
const LARGE_MEMORY_MIB: u64 = 6144;
const BYTES_PER_MIB: u64 = 1 << 20;
/// The log line in which the daemon states the ceilings it computed.
const CEILINGS_LOG: &str = "agent cgroup ceilings";

/// A field of the daemon's ceilings log line.
fn logged_ceiling(vm: &Vm, field: &str) -> String {
    let script = format!("journalctl -u vm-daemon --no-pager -o cat | grep '{CEILINGS_LOG}'");
    let line = sh(vm, &script).must("the ceilings log line");
    let line: Value = serde_json::from_str(&line).expect("one JSON log line");
    line["fields"][field].as_str().expect(field).to_string()
}

/// `CPUQuotaPerSecUSec` of `cpus` by the rule: half the CPUs, at least 2 s per second.
fn cpu_quota_per_sec(cpus: u64) -> String {
    format!("{}s", (cpus / 2).max(2))
}

#[tokio::test]
async fn a_bigger_guest_gets_bigger_limits_on_real_units() {
    let Some(vm) = vm(Role::Large) else { return };
    let id = new_agent();
    let lower = id.to_ascii_lowercase();
    ensure(&vm, &id, false).await;
    let half_guest = LARGE_MEMORY_MIB / 2 * BYTES_PER_MIB;
    let cpus: u64 = var("AGENT_VM_LARGE_CPUS")
        .expect("AGENT_VM_LARGE_CPUS is not set: run scripts/agent-vm-test.sh")
        .parse()
        .expect("AGENT_VM_LARGE_CPUS is a number");

    let desktop = unit_of(&id);
    assert_eq!(show(&vm, &desktop, "MemoryMax"), half_guest.to_string());
    assert_eq!(
        show(&vm, &desktop, "CPUQuotaPerSecUSec"),
        cpu_quota_per_sec(cpus)
    );

    // The tcp transport refuses start_program, so the daemon only states this ceiling here. The
    // exact command it runs on vsock with that value proves what the slice then gets.
    let cfg = DesktopConfig {
        transport: Transport::Vsock,
        program_memory_max: logged_ceiling(&vm, "program_memory_max"),
        ..DesktopConfig::default()
    };
    let manager = DesktopManager::new(Arc::new(FakeHost::new()), cfg);
    run_cmd(&vm, &manager.program_slice_limits(&lower)).must("set-property on the programs slice");
    let slice = format!("magnet_agent_{lower}-programs.slice");
    assert_eq!(show(&vm, &slice, "MemoryMax"), half_guest.to_string());
}
