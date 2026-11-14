use std::path::Path;
use std::sync::Arc;

use super::limits::*;
use super::programs_unit::Screen;
use super::session::{DesktopConfig, DesktopManager};
use crate::host::FakeHost;

const KIB_PER_MIB: u64 = 1024;

fn limits(mem_mib: u64, cpus: u32) -> GuestLimits {
    guest_limits(mem_mib * KIB_PER_MIB, cpus)
}

fn today() -> GuestLimits {
    GuestLimits {
        memory_max: "2G".into(),
        program_memory_max: "768M".into(),
        cpu_quota: "200%".into(),
        tasks_max: 512,
        program_tasks_max: 128,
    }
}

#[test]
fn a_two_gib_guest_gets_todays_values() {
    // A real 2 GiB guest reports a little under 2048 MiB.
    assert_eq!(limits(2000, 2), today());
}

#[test]
fn exactly_2048_mib_gets_todays_values() {
    assert_eq!(limits(2048, 2), today());
}

#[test]
fn the_defaults_equal_the_floor_limits() {
    let cfg = DesktopConfig::default();
    assert_eq!(cfg.memory_max, today().memory_max);
    assert_eq!(cfg.program_memory_max, today().program_memory_max);
    assert_eq!(cfg.cpu_quota, today().cpu_quota);
    assert_eq!(cfg.tasks_max, today().tasks_max);
    assert_eq!(cfg.program_tasks_max, today().program_tasks_max);
}

#[test]
fn a_four_gib_guest_raises_only_the_program_ceiling() {
    let l = limits(4096, 2);
    assert_eq!(l.memory_max, "2G");
    assert_eq!(l.tasks_max, 512);
    assert_eq!(l.program_tasks_max, 128);
    assert_eq!(l.program_memory_max, "2048M");
    assert_eq!(l.cpu_quota, "200%");
}

#[test]
fn an_eight_gib_guest_with_four_cpus() {
    let l = limits(8192, 4);
    assert_eq!(l.memory_max, "4096M");
    assert_eq!(l.program_memory_max, "4096M");
    assert_eq!(l.cpu_quota, "200%");
}

#[test]
fn a_sixteen_gib_guest_with_eight_cpus() {
    let l = limits(16384, 8);
    assert_eq!(l.memory_max, "8192M");
    assert_eq!(l.program_memory_max, "8192M");
    assert_eq!(l.cpu_quota, "400%");
    assert_eq!(l.tasks_max, 2048);
    assert_eq!(l.program_tasks_max, 512);
}

#[test]
fn an_odd_cpu_count_rounds_the_quota_down_to_whole_percent() {
    assert_eq!(limits(2048, 5).cpu_quota, "250%");
}

fn unit_args(cfg: DesktopConfig, screen: Screen) -> Vec<String> {
    let m = DesktopManager::new(Arc::new(FakeHost::new()), cfg);
    m.program_unit_on("abc", "u", "p", "true", false, screen)
        .args
}

#[test]
fn a_desktop_program_gets_the_old_desktop_units_limits_and_others_keep_theirs() {
    let desktop = unit_args(DesktopConfig::default(), Screen::Desktop(3));
    for want in ["TasksMax=512", "MemoryMax=2G", "OOMScoreAdjust=500"] {
        assert!(desktop.contains(&want.to_string()), "{want} in {desktop:?}");
    }
    for other in [Screen::None, Screen::Own] {
        let args = unit_args(DesktopConfig::default(), other);
        for want in ["TasksMax=128", "MemoryMax=768M"] {
            assert!(args.contains(&want.to_string()), "{want} in {args:?}");
        }
    }
}

#[test]
fn a_desktop_program_scales_with_the_agent_slice() {
    let cfg = apply_guest_size(DesktopConfig::default(), Some(16384 * KIB_PER_MIB), None);
    let args = unit_args(cfg, Screen::Desktop(3));
    assert!(args.contains(&"MemoryMax=8192M".to_string()), "{args:?}");
}

#[test]
fn the_agent_slice_is_capped_at_twice_the_unit_cap_and_saturates() {
    let m = DesktopManager::new(Arc::new(FakeHost::new()), DesktopConfig::default());
    let cmd = m.agent_slice_limits("abc");
    assert_eq!(cmd.program, "systemctl");
    assert_eq!(
        cmd.args,
        [
            "set-property",
            "--runtime",
            "magnet_agent_abc.slice",
            "TasksMax=1024"
        ]
    );
    let cfg = DesktopConfig {
        tasks_max: u32::MAX,
        ..DesktopConfig::default()
    };
    let huge = DesktopManager::new(Arc::new(FakeHost::new()), cfg).agent_slice_limits("abc");
    assert_eq!(huge.args[3], format!("TasksMax={}", u32::MAX));
}

#[test]
fn meminfo_total_is_parsed_in_kib() {
    let text = "MemTotal:       16384000 kB\nMemFree:         1000 kB\n";
    assert_eq!(parse_mem_total_kib(text), Some(16_384_000));
}

#[test]
fn a_malformed_meminfo_has_no_total() {
    assert_eq!(parse_mem_total_kib(""), None);
    assert_eq!(parse_mem_total_kib("MemFree: 5 kB\n"), None);
    assert_eq!(parse_mem_total_kib("MemTotal: lots kB\n"), None);
    assert_eq!(parse_mem_total_kib("MemTotal:\n"), None);
}

#[test]
fn memory_max_is_parsed_from_bytes_to_kib() {
    assert_eq!(
        parse_memory_max_kib("2147483648\n"),
        Some(2048 * KIB_PER_MIB)
    );
}

#[test]
fn memory_max_without_a_number_is_no_limit() {
    assert_eq!(parse_memory_max_kib("max\n"), None);
    assert_eq!(parse_memory_max_kib(""), None);
    assert_eq!(parse_memory_max_kib("-1"), None);
}

#[test]
fn the_own_cgroup_is_the_v2_line() {
    let text = "1:name=systemd:/old\n0::/system.slice/vm-daemon.service\n";
    assert_eq!(
        parse_own_cgroup(text),
        Some("/system.slice/vm-daemon.service")
    );
    assert_eq!(parse_own_cgroup("1:memory:/v1-only\n"), None);
}

#[test]
fn an_ancestors_limit_confines_the_daemon_and_the_tightest_wins() {
    // As in a systemd container: the unit says max, the engine's scope holds the limit.
    let read = |file: &Path| match file.to_str().unwrap() {
        "/sys/fs/cgroup/docker.scope/vm-daemon.service/memory.max" => Some("max\n".to_string()),
        "/sys/fs/cgroup/docker.scope/memory.max" => Some("2147483648\n".to_string()),
        "/sys/fs/cgroup/memory.max" => None,
        other => panic!("read outside the daemon's cgroup path: {other}"),
    };
    let limit = cgroup_memory_limit_kib("/docker.scope/vm-daemon.service", read);
    assert_eq!(limit, Some(2048 * KIB_PER_MIB));

    let tighter_leaf = |file: &Path| {
        let bytes = if file.parent().unwrap().ends_with("leaf") {
            1 << 30
        } else {
            1_u64 << 31
        };
        Some(bytes.to_string())
    };
    let limit = cgroup_memory_limit_kib("/parent/leaf", tighter_leaf);
    assert_eq!(limit, Some(1024 * KIB_PER_MIB));
}

#[test]
fn no_readable_limit_on_the_path_is_no_limit() {
    assert_eq!(
        cgroup_memory_limit_kib("/a/b", |_| Some("max".to_string())),
        None
    );
    assert_eq!(cgroup_memory_limit_kib("/a/b", |_| None), None);
    assert_eq!(cgroup_memory_limit_kib("/", |_| None), None);
}

#[test]
fn the_smaller_of_mem_total_and_the_cgroup_limit_is_the_guest() {
    assert_eq!(guest_memory_kib(32_000, Some(2_000)), 2_000);
    assert_eq!(guest_memory_kib(2_000, Some(32_000)), 2_000);
    assert_eq!(guest_memory_kib(2_000, None), 2_000);
}

#[test]
fn an_unreadable_guest_keeps_the_configured_limits() {
    let cfg = apply_guest_size(DesktopConfig::default(), None, Some(8));
    assert_eq!(cfg.memory_max, "2G");
    let cfg = apply_guest_size(
        DesktopConfig::default(),
        Some(16 * 1024 * KIB_PER_MIB),
        None,
    );
    assert_eq!(cfg.cpu_quota, "200%");
}

#[test]
fn a_readable_guest_scales_the_config() {
    let cfg = apply_guest_size(DesktopConfig::default(), Some(16384 * KIB_PER_MIB), Some(8));
    assert_eq!(cfg.memory_max, "8192M");
    assert_eq!(cfg.cpu_quota, "400%");
    assert_eq!(cfg.tasks_max, 2048);
    assert_eq!(cfg.program_tasks_max, 512);
}

#[test]
fn an_unknown_guest_size_keeps_the_configured_task_caps() {
    let cfg = apply_guest_size(DesktopConfig::default(), None, Some(8));
    assert_eq!(cfg.tasks_max, 512);
    assert_eq!(cfg.program_tasks_max, 128);
}

#[test]
fn a_big_guest_raises_the_program_unit_task_caps() {
    let cfg = apply_guest_size(DesktopConfig::default(), Some(16384 * KIB_PER_MIB), None);
    let desktop = unit_args(cfg.clone(), Screen::Desktop(3));
    assert!(
        desktop.contains(&"TasksMax=2048".to_string()),
        "{desktop:?}"
    );
    let plain = unit_args(cfg, Screen::None);
    assert!(plain.contains(&"TasksMax=512".to_string()), "{plain:?}");
}

#[test]
fn the_task_caps_grow_with_the_guest_and_round_up_its_shortfall() {
    // A real guest reports a little under its nominal size: a 16 GiB VM shows about 16,000 MiB.
    for (mem_mib, tasks_max, program_tasks_max) in [
        (16_000, 2048, 512),
        (8_000, 1024, 256),
        (3_900, 512, 128),
        (2048, 512, 128),
        (16_384, 2048, 512),
    ] {
        let l = limits(mem_mib, 2);
        assert_eq!(
            (l.tasks_max, l.program_tasks_max),
            (tasks_max, program_tasks_max),
            "{mem_mib} MiB"
        );
    }
}
