//! Deadlines of the `AgentInput` calls from the computer runtime to a VM daemon. Installs can
//! take minutes, and a start must end before the owner row's in-flight mark does, so `install` and
//! `start_program` get one; a `run_job` is started like a program and gets the same one; the home
//! kinds get one each too; every other kind keeps its call unbounded.

use std::future::Future;
use std::time::Duration;

use token_verify::input::{is_home_file, is_home_read};
use token_verify::install::{INSTALL_STOP_BUDGET_S, INSTALL_TIMEOUT_S};

/// Seconds allowed for the daemon's work after apt: the setuid/setgid strip (a `find` over the
/// root filesystem), the apt list cleanup and the second package listing.
const INSTALL_HARDEN_ALLOWANCE_S: u64 = 60;
/// Seconds left for the daemon's answer to travel back once its work is done.
const INSTALL_ANSWER_SLACK_S: u64 = 30;
/// Grace past the daemon's install timeout ([`INSTALL_TIMEOUT_S`]), in seconds, so the daemon's
/// answer arrives first: the longest stop of the timed-out apt unit ([`INSTALL_STOP_BUDGET_S`]),
/// then the strip and cleanup ([`INSTALL_HARDEN_ALLOWANCE_S`]), then the answer itself
/// ([`INSTALL_ANSWER_SLACK_S`]). Should it still pass, the daemon finishes the strip anyway.
pub const INSTALL_DEADLINE_MARGIN_S: u64 =
    INSTALL_STOP_BUDGET_S + INSTALL_HARDEN_ALLOWANCE_S + INSTALL_ANSWER_SLACK_S;

/// How long a `start_program` may take: the daemon's own work is short, but it queues behind a
/// stop of the agent's programs. `crate::programs::PROGRAM_START_TRACK_S` must outlast this, or a
/// stop could forget an owner while its start is still on the wire.
pub const START_PROGRAM_DEADLINE_S: u64 = 120;

/// How long a home read, list, grep or glob may take.
pub const HOME_READ_DEADLINE_S: u64 = 30;
/// How long a home write, edit or delete may take.
pub const HOME_WRITE_DEADLINE_S: u64 = 60;

const INSTALL_KIND: &str = "install";
const START_PROGRAM_KIND: &str = "start_program";
/// Kind of a job: its start is short too, and queues behind a stop like a `start_program`.
const RUN_JOB_KIND: &str = "run_job";

/// The deadline of an `AgentInput` of `kind`; `None` when that kind has none.
#[must_use]
pub fn input_deadline(kind: &str) -> Option<Duration> {
    match kind {
        INSTALL_KIND => Some(Duration::from_secs(
            INSTALL_TIMEOUT_S + INSTALL_DEADLINE_MARGIN_S,
        )),
        START_PROGRAM_KIND | RUN_JOB_KIND => Some(Duration::from_secs(START_PROGRAM_DEADLINE_S)),
        home if is_home_read(home) => Some(Duration::from_secs(HOME_READ_DEADLINE_S)),
        home if is_home_file(home) => Some(Duration::from_secs(HOME_WRITE_DEADLINE_S)),
        _ => None,
    }
}

/// Runs `call` for at most `deadline` when there is one. `None` when the deadline passed first;
/// the call is then dropped.
pub async fn within<T, E>(
    deadline: Option<Duration>,
    call: impl Future<Output = Result<T, E>>,
) -> Option<Result<T, E>> {
    match deadline {
        None => Some(call.await),
        Some(d) => tokio::time::timeout(d, call).await.ok(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_install_and_start_program_have_a_deadline() {
        assert_eq!(
            input_deadline("install"),
            Some(Duration::from_secs(
                INSTALL_TIMEOUT_S + INSTALL_DEADLINE_MARGIN_S
            ))
        );
        assert_eq!(
            input_deadline("start_program"),
            Some(Duration::from_secs(START_PROGRAM_DEADLINE_S))
        );
        assert_eq!(
            input_deadline("run_job"),
            Some(Duration::from_secs(START_PROGRAM_DEADLINE_S))
        );
        for kind in [
            "move",
            "click",
            "scroll",
            "type",
            "key",
            "exec",
            "ui_tree",
            "screenshot",
            "list_programs",
            "program_logs",
            "stop_program",
            "keep_program_awake",
        ] {
            assert_eq!(input_deadline(kind), None, "{kind}");
        }
    }

    #[test]
    fn home_reads_get_30_seconds_and_home_changes_60() {
        for kind in ["home_read", "home_list", "home_grep", "home_glob"] {
            assert_eq!(
                input_deadline(kind),
                Some(Duration::from_secs(30)),
                "{kind}"
            );
        }
        for kind in ["home_write", "home_edit", "home_delete"] {
            assert_eq!(
                input_deadline(kind),
                Some(Duration::from_secs(60)),
                "{kind}"
            );
        }
        assert_eq!(input_deadline("home_view"), None);
    }

    #[test]
    fn the_install_deadline_outlasts_the_daemon_timeout_stop_and_strip() {
        assert_eq!(INSTALL_TIMEOUT_S, 600);
        // 20 s to stop the unit, 60 s to strip and clean up, 30 s for the answer.
        assert_eq!(INSTALL_DEADLINE_MARGIN_S, 110);
    }

    #[tokio::test(start_paused = true)]
    async fn a_call_past_its_deadline_is_dropped_as_elapsed() {
        let slow = std::future::pending::<Result<u8, ()>>();
        assert_eq!(within(Some(Duration::from_secs(1)), slow).await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_call_without_a_deadline_returns_its_own_answer() {
        assert_eq!(within(None, async { Ok::<_, ()>(7u8) }).await, Some(Ok(7)));
    }
}
