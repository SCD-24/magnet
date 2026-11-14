//! Guest-size scaling of the cgroup ceilings, so a bigger agent VM gives agents more, and the
//! limits of a program unit.
//!
//! Every limit here is a ceiling (`MemoryMax`, `CPUQuota`), not a reservation: nothing is
//! set aside for an agent, and a ceiling above what the guest has left simply never trips.
//! [`DesktopConfig::default`] stays constant (the limits of a 2 GiB, 2 vCPU guest); the daemon
//! applies [`scale_to_guest`] to the config it builds at startup.
//!
//! The guest's memory is the smaller of `MemTotal` and the tightest `memory.max` on the daemon's
//! cgroup path: a daemon confined to less memory than the machine has (a container's
//! `/proc/meminfo` shows the host) must not compute from the machine.

use std::path::Path;

use super::input::slice_name;
use super::programs::DEFAULT_PROGRAM_MEMORY_MAX;
use super::programs_unit::Screen;
use super::session::{DesktopConfig, DesktopManager};
use crate::host::Cmd;

/// `MemoryMax` of an agent slice on a guest of 2 GiB or less.
const BASE_MEMORY_MAX: &str = "2G";
/// `CPUQuota` of an agent slice on a guest of 2 CPUs or less.
const BASE_CPU_QUOTA: &str = "200%";
/// [`BASE_MEMORY_MAX`] in MiB.
const BASE_MEMORY_MIB: u64 = 2048;
/// [`DEFAULT_PROGRAM_MEMORY_MAX`] in MiB.
const BASE_PROGRAM_MEMORY_MIB: u64 = 768;
/// [`BASE_CPU_QUOTA`] in percent.
const BASE_CPU_PERCENT: u64 = 200;
const KIB_PER_MIB: u64 = 1024;
/// Half of the guest: the share of its memory one agent's slice may use.
const MEMORY_DIVISOR: u64 = 2;
/// Percent of CPU per two vCPUs: half the CPU count x 100%.
const CPU_PERCENT_PER_CPU: u64 = 50;
/// The `/proc/meminfo` key holding the guest's total memory, in kB.
const MEM_TOTAL_KEY: &str = "MemTotal:";
/// Where the machine's memory is read from.
const MEMINFO_PATH: &str = "/proc/meminfo";
const BYTES_PER_KIB: u64 = 1024;
/// Where the daemon's own cgroup is listed.
const OWN_CGROUP_PATH: &str = "/proc/self/cgroup";
/// What the cgroup v2 line of [`OWN_CGROUP_PATH`] starts with.
const CGROUP_V2_PREFIX: &str = "0::";
/// Where the cgroup v2 hierarchy is mounted.
const CGROUP_ROOT: &str = "/sys/fs/cgroup";
/// The file holding a cgroup's memory limit, in bytes or `max`.
const MEMORY_MAX_FILE: &str = "memory.max";
/// `TasksMax` of a desktop or `exec` unit on a guest of 2 GiB or less.
pub(super) const BASE_TASKS_MAX: u32 = 512;
/// `TasksMax` of a program without the desktop on a guest of 2 GiB or less; one on the desktop
/// gets `DesktopConfig::tasks_max`.
pub(super) const PROGRAM_TASKS_MAX: u32 = 128;
/// How many times a unit's `TasksMax` the agent slice holds together.
const AGENT_SLICE_TASKS_FACTOR: u32 = 2;
/// Positive, so the OOM killer takes a program before the desktop.
const PROGRAM_OOM_SCORE_ADJUST: i32 = 500;
/// Below systemd's default of 100, so a busy program does not starve the desktop.
const PROGRAM_CPU_WEIGHT: u32 = 20;
/// Bounds `systemctl stop` on a program that ignores SIGTERM: stop must always finish.
const PROGRAM_STOP_TIMEOUT_S: u32 = 10;

/// The scaled limits of one guest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct GuestLimits {
    /// `MemoryMax` of an agent slice.
    pub memory_max: String,
    /// `MemoryMax` of an agent's programs together.
    pub program_memory_max: String,
    /// `CPUQuota` of an agent slice.
    pub cpu_quota: String,
    /// `TasksMax` of a desktop or `exec` unit.
    pub tasks_max: u32,
    /// `TasksMax` of a program unit without the desktop.
    pub program_tasks_max: u32,
}

/// The ceilings for a guest with `mem_kib` KiB of memory and `cpus` CPUs: the larger of today's
/// value and half the guest. The task caps grow by the factor the agent's `MemoryMax` grows by.
/// A guest of 2048 MiB or less gets exactly today's values.
pub(super) fn guest_limits(mem_kib: u64, cpus: u32) -> GuestLimits {
    let guest_mib = mem_kib / KIB_PER_MIB;
    // Not scaled: a real 2 GiB guest reports under 2048 MiB, and half of it already exceeds
    // the program ceiling.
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

/// `base` times `factor`, saturating at `u32::MAX`.
fn scaled_tasks(base: u32, factor: u64) -> u32 {
    u32::try_from(u64::from(base) * factor).unwrap_or(u32::MAX)
}

/// `{mib}M` when it exceeds `base_mib`, else the unchanged `base` text.
fn mib_or(mib: u64, base_mib: u64, base: &str) -> String {
    if mib > base_mib {
        format!("{mib}M")
    } else {
        base.into()
    }
}

/// The agent's child slice: the dash nests it inside `magnet_agent_<id>.slice`. The cap sits here
/// because the parent also holds the desktop and `exec`, whose limits must not change.
pub(super) fn programs_slice(lower_id: &str) -> String {
    format!(
        "{}-programs.slice",
        slice_name(lower_id).trim_end_matches(".slice")
    )
}

impl DesktopManager {
    /// Caps the tasks of the whole agent slice at [`AGENT_SLICE_TASKS_FACTOR`] times a unit's cap,
    /// so the slice, not one unit, is what a fork bomb meets. Like [`Self::program_slice_limits`],
    /// it works before the slice is loaded and runs at every start. Public for the image tests.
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

    /// Sets the cap on the agent's programs slice. It works before the slice is loaded, and it does
    /// not outlive a boot, so it runs at every start. Public for the image tests.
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

    /// The slice and `MemoryMax` of a program unit on `screen`. A desktop program sits in the agent
    /// slice with the limit of the desktop unit it replaces (the slice's own `MemoryMax`), not in
    /// the programs slice under the shared cap.
    pub(super) fn program_cgroup(&self, id: &str, screen: Screen) -> (String, String) {
        match screen {
            Screen::Desktop(_) => (slice_name(id), self.cfg.memory_max.clone()),
            Screen::None | Screen::Own => (programs_slice(id), self.cfg.program_memory_max.clone()),
        }
    }

    /// A program unit's resource limits on `screen`, with `memory_max` as its `MemoryMax`, and how
    /// it ends. A desktop program keeps the desktop unit's `TasksMax`: a browser starts well over
    /// [`DesktopConfig::program_tasks_max`] threads, and at the cap `pthread_create` fails and it crashes.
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
            // A clean exit would otherwise unload the unit at once, and it could not be listed.
            "RemainAfterExit=yes".into(),
            // `NAMESPACE_INIT` keeps `unshare`, the main process, alive until the namespace is
            // empty, and this holds the unit running until those last two have gone as well.
            "ExitType=cgroup".into(),
            format!("Environment=NO_PROXY={no_proxy} no_proxy={no_proxy}"),
        ]
    }
}

/// `MemTotal` in KiB from the text of `/proc/meminfo`; `None` when absent or malformed.
pub(super) fn parse_mem_total_kib(text: &str) -> Option<u64> {
    let line = text.lines().find(|l| l.starts_with(MEM_TOTAL_KEY))?;
    line[MEM_TOTAL_KEY.len()..]
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

/// A `memory.max` in KiB; `None` for `max` or anything else that is not a number.
pub(super) fn parse_memory_max_kib(text: &str) -> Option<u64> {
    Some(text.trim().parse::<u64>().ok()? / BYTES_PER_KIB)
}

/// The cgroup v2 path in the text of `/proc/self/cgroup`; `None` when there is none.
pub(super) fn parse_own_cgroup(text: &str) -> Option<&str> {
    text.lines().find_map(|l| l.strip_prefix(CGROUP_V2_PREFIX))
}

/// The tightest `memory.max`, in KiB, from `cgroup` up to the hierarchy's root. Every ancestor
/// confines the process too, and the limit is often not on the leaf: in a systemd container the
/// daemon's unit says `max` and the engine's scope two levels up holds the limit. An unreadable
/// file or `max` adds no limit. `read` gives the content of a file.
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

/// The memory this guest has for the daemon: `MemTotal`, or the cgroup limit when that is smaller.
pub(super) fn guest_memory_kib(mem_total_kib: u64, cgroup_limit_kib: Option<u64>) -> u64 {
    cgroup_limit_kib.map_or(mem_total_kib, |limit| limit.min(mem_total_kib))
}

/// The limit on the daemon's own cgroup path; `None` when there is none or it cannot be read.
fn own_cgroup_limit_kib() -> Option<u64> {
    let own = std::fs::read_to_string(OWN_CGROUP_PATH).ok()?;
    cgroup_memory_limit_kib(parse_own_cgroup(&own)?, |file| {
        std::fs::read_to_string(file).ok()
    })
}

/// `cfg` with its limits scaled to the guest. A size that is unknown (`None`) leaves the
/// matching limits as configured.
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

/// Scales `cfg` to this guest, reading `/proc/meminfo`, the daemon's cgroup limit and the CPU
/// count (`available_parallelism` already honours `cpu.max`). When `MemTotal` or the count cannot
/// be read, the matching limits stay as configured and a warning is logged.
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
