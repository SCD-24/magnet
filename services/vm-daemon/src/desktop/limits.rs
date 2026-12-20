use std::path::Path;

use super::input::slice_name;
use super::programs::DEFAULT_PROGRAM_MEMORY_MAX;
use super::programs_unit::Screen;
use super::session::{DesktopConfig, DesktopManager};
use crate::host::Cmd;

const BASE_MEMORY_MAX: &str = "2G";
const BASE_CPU_QUOTA: &str = "200%";
const BASE_MEMORY_MIB: u64 = 2048;
const BASE_PROGRAM_MEMORY_MIB: u64 = 768;
const BASE_CPU_PERCENT: u64 = 200;
const KIB_PER_MIB: u64 = 1024;
const MEMORY_DIVISOR: u64 = 2;
const CPU_PERCENT_PER_CPU: u64 = 50;
const MEM_TOTAL_KEY: &str = "MemTotal:";
const MEMINFO_PATH: &str = "/proc/meminfo";
const BYTES_PER_KIB: u64 = 1024;
const OWN_CGROUP_PATH: &str = "/proc/self/cgroup";
const CGROUP_V2_PREFIX: &str = "0::";
const CGROUP_ROOT: &str = "/sys/fs/cgroup";
const MEMORY_MAX_FILE: &str = "memory.max";
pub(super) const BASE_TASKS_MAX: u32 = 512;
pub(super) const PROGRAM_TASKS_MAX: u32 = 128;
const AGENT_SLICE_TASKS_FACTOR: u32 = 2;
const PROGRAM_OOM_SCORE_ADJUST: i32 = 500;
const PROGRAM_CPU_WEIGHT: u32 = 20;
const PROGRAM_STOP_TIMEOUT_S: u32 = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct GuestLimits {
    pub memory_max: String,
    pub program_memory_max: String,
    pub cpu_quota: String,
    pub tasks_max: u32,
    pub program_tasks_max: u32,
}

pub(super) fn guest_limits(mem_kib: u64, cpus: u32) -> GuestLimits {
    let guest_mib = mem_kib / KIB_PER_MIB;
    let half_mib = if guest_mib > BASE_MEMORY_MIB {
        guest_mib / MEMORY_DIVISOR
    } else {
        0
    };
    let factor = half_mib.max(BASE_MEMORY_MIB).div_ceil(BASE_MEMORY_MIB);
    let percent = u64::from(cpus) * CPU_PERCENT_PER_CPU;
    GuestLimits {
        memory_max: mib_or(half_mib, BASE_MEMORY_MIB, BASE_MEMORY_MAX),
        program_memory_max: mib_or(
            half_mib,
            BASE_PROGRAM_MEMORY_MIB,
            DEFAULT_PROGRAM_MEMORY_MAX,
        ),
        cpu_quota: if percent > BASE_CPU_PERCENT {
            format!("{percent}%")
        } else {
            BASE_CPU_QUOTA.into()
        },
        tasks_max: scaled_tasks(BASE_TASKS_MAX, factor),
        program_tasks_max: scaled_tasks(PROGRAM_TASKS_MAX, factor),
    }
}

fn scaled_tasks(base: u32, factor: u64) -> u32 {
    u32::try_from(u64::from(base) * factor).unwrap_or(u32::MAX)
}

fn mib_or(mib: u64, base_mib: u64, base: &str) -> String {
    if mib > base_mib {
        format!("{mib}M")
    } else {
        base.into()
    }
}

pub(super) fn programs_slice(lower_id: &str) -> String {
    format!(
        "{}-programs.slice",
        slice_name(lower_id).trim_end_matches(".slice")
    )
}

impl DesktopManager {
    #[must_use]
    pub fn agent_slice_limits(&self, id: &str) -> Cmd {
        let cap = self.cfg.tasks_max.saturating_mul(AGENT_SLICE_TASKS_FACTOR);
        Cmd::new(
            "systemctl",
            [
                "set-property",
                "--runtime",
                &slice_name(id),
                &format!("TasksMax={cap}"),
            ],
        )
    }

    #[must_use]
    pub fn program_slice_limits(&self, id: &str) -> Cmd {
        let memory = format!("MemoryMax={}", self.cfg.program_memory_max);
        Cmd::new(
            "systemctl",
            [
                "set-property",
                "--runtime",
                &programs_slice(id),
                &memory,
                "MemorySwapMax=0",
            ],
        )
    }

    pub(super) fn program_cgroup(&self, id: &str, screen: Screen) -> (String, String) {
        match screen {
            Screen::Desktop(_) => (slice_name(id), self.cfg.memory_max.clone()),
            Screen::None | Screen::Own => (programs_slice(id), self.cfg.program_memory_max.clone()),
        }
    }

    pub(super) fn program_limits(&self, screen: Screen, memory_max: &str) -> [String; 9] {
        let tasks_max = match screen {
            Screen::Desktop(_) => self.cfg.tasks_max,
            Screen::None | Screen::Own => self.cfg.program_tasks_max,
        };
        let no_proxy = "127.0.0.1,localhost";
        [
            format!("MemoryMax={memory_max}"),
            "MemorySwapMax=0".into(),
            format!("OOMScoreAdjust={PROGRAM_OOM_SCORE_ADJUST}"),
            format!("CPUWeight={PROGRAM_CPU_WEIGHT}"),
            format!("TasksMax={tasks_max}"),
            format!("TimeoutStopSec={PROGRAM_STOP_TIMEOUT_S}"),
            "RemainAfterExit=yes".into(),
            "ExitType=cgroup".into(),
            format!("Environment=NO_PROXY={no_proxy} no_proxy={no_proxy}"),
        ]
    }
}

pub(super) fn parse_mem_total_kib(text: &str) -> Option<u64> {
    let line = text.lines().find(|l| l.starts_with(MEM_TOTAL_KEY))?;
    line[MEM_TOTAL_KEY.len()..]
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

pub(super) fn parse_memory_max_kib(text: &str) -> Option<u64> {
    Some(text.trim().parse::<u64>().ok()? / BYTES_PER_KIB)
}

pub(super) fn parse_own_cgroup(text: &str) -> Option<&str> {
    text.lines().find_map(|l| l.strip_prefix(CGROUP_V2_PREFIX))
}

pub(super) fn cgroup_memory_limit_kib(
    cgroup: &str,
    read: impl Fn(&Path) -> Option<String>,
) -> Option<u64> {
    let leaf = Path::new(CGROUP_ROOT).join(cgroup.trim_start_matches('/'));
    leaf.ancestors()
        .take_while(|dir| dir.starts_with(CGROUP_ROOT))
        .filter_map(|dir| parse_memory_max_kib(&read(&dir.join(MEMORY_MAX_FILE))?))
        .min()
}

pub(super) fn guest_memory_kib(mem_total_kib: u64, cgroup_limit_kib: Option<u64>) -> u64 {
    cgroup_limit_kib.map_or(mem_total_kib, |limit| limit.min(mem_total_kib))
}

fn own_cgroup_limit_kib() -> Option<u64> {
    let own = std::fs::read_to_string(OWN_CGROUP_PATH).ok()?;
    cgroup_memory_limit_kib(parse_own_cgroup(&own)?, |file| {
        std::fs::read_to_string(file).ok()
    })
}

pub(super) fn apply_guest_size(
    mut cfg: DesktopConfig,
    mem_kib: Option<u64>,
    cpus: Option<u32>,
) -> DesktopConfig {
    if let Some(mem_kib) = mem_kib {
        let l = guest_limits(mem_kib, 0);
        cfg.memory_max = l.memory_max;
        cfg.program_memory_max = l.program_memory_max;
        cfg.tasks_max = l.tasks_max;
        cfg.program_tasks_max = l.program_tasks_max;
    }
    if let Some(cpus) = cpus {
        cfg.cpu_quota = guest_limits(0, cpus).cpu_quota;
    }
    cfg
}

pub fn scale_to_guest(cfg: DesktopConfig) -> DesktopConfig {
    let mem_kib = std::fs::read_to_string(MEMINFO_PATH)
        .map_err(|e| e.to_string())
        .and_then(|t| parse_mem_total_kib(&t).ok_or_else(|| "no MemTotal".to_string()))
        .inspect_err(|e| tracing::warn!(error = %e, "guest memory unknown: default limits kept"))
        .ok()
        .map(|total| guest_memory_kib(total, own_cgroup_limit_kib()));
    let cpus = std::thread::available_parallelism()
        .map(|n| u32::try_from(n.get()).unwrap_or(u32::MAX))
        .inspect_err(|e| tracing::warn!(error = %e, "guest CPU count unknown: default limits kept"))
        .ok();
    let cfg = apply_guest_size(cfg, mem_kib, cpus);
    tracing::info!(
        memory_max = %cfg.memory_max,
        program_memory_max = %cfg.program_memory_max,
        cpu_quota = %cfg.cpu_quota,
        "agent cgroup ceilings"
    );
    cfg
}
