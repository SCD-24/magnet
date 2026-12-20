mod capture;
mod click_guard;
mod exec;
mod exec_net;
mod exec_opts;
mod exec_root;
mod home_files;
mod home_owners;
mod home_repair;
mod input;
mod jobs;
mod limits;
mod programs;
mod programs_awake;
mod programs_marks;
mod programs_names;
mod programs_unit;
mod read_page;
mod read_page_markdown;
mod safe_mount;
mod scratch;
mod session;
mod session_unit;
mod set_value;
mod task_scratch;
mod uid_map;
mod verify;
mod wait;
mod workspace;
mod xdotool;

#[cfg(test)]
mod capture_tests;
#[cfg(test)]
mod click_guard_tests;
#[cfg(test)]
mod exec_root_tests;
#[cfg(test)]
mod exec_tests;
#[cfg(test)]
mod home_files_tests;
#[cfg(test)]
mod input_tests;
#[cfg(test)]
mod limits_tests;
#[cfg(test)]
mod programs_access_tests;
#[cfg(test)]
mod programs_awake_tests;
#[cfg(test)]
mod programs_lifecycle_tests;
#[cfg(test)]
mod programs_marks_tests;
#[cfg(test)]
mod programs_names_tests;
#[cfg(test)]
mod programs_tests;
#[cfg(test)]
mod read_page_tests;
#[cfg(test)]
mod session_tests;
#[cfg(test)]
mod set_value_tests;
#[cfg(test)]
mod unattended_tests;
#[cfg(test)]
mod wait_tests;

pub use capture::{
    CONTENT_TYPE_PNG, RESULT_MAX_BYTES, SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_HEIGHT,
    SCREENSHOT_MAX_WIDTH, SCREENSHOT_TIMEOUT, UI_TREE_MAX_BYTES, UI_TREE_MAX_NODES,
    UI_TREE_TIMEOUT,
};
pub use exec::{EXEC_COMMAND_MAX_BYTES, EXEC_STDERR_MAX_BYTES, EXEC_STDOUT_MAX_BYTES};
pub use exec_opts::{ExecMode, ExecOpts};
pub(crate) use input::is_ulid;
pub use input::{agent_id_of_user, user_name, InputOutput, CONTENT_TYPE_JSON};
pub use jobs::RunJob;
pub use limits::scale_to_guest;
pub use programs::{
    raise_port_floor, EPHEMERAL_RANGE_SYSCTL, MAX_PROGRAMS_PER_AGENT, PORT_FLOOR_SYSCTL,
    PROGRAM_PORT_MAX, PROGRAM_PORT_MIN,
};
pub use programs_marks::{ProgramLogMark, LOG_MARKS_MAX_NAMES};
pub use programs_names::ProgramExit;
pub use programs_unit::{program_unit_name, Screen};
pub use session::{
    DesktopConfig, DesktopInfo, DesktopManager, DesktopRequest, MAX_AGENT_UID, MIN_AGENT_UID,
};
pub use task_scratch::ScratchCleared;
pub use workspace::{BranchOutcome, BranchResult, MergedWorkspaces, TargetOutcome, WorkspaceError};
