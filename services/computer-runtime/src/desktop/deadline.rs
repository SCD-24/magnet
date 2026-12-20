use std::future::Future;
use std::time::Duration;

use token_verify::input::{is_home_file, is_home_read};
use token_verify::install::{INSTALL_STOP_BUDGET_S, INSTALL_TIMEOUT_S};

const INSTALL_HARDEN_ALLOWANCE_S: u64 = 60;
const INSTALL_ANSWER_SLACK_S: u64 = 30;
pub const INSTALL_DEADLINE_MARGIN_S: u64 =
    INSTALL_STOP_BUDGET_S + INSTALL_HARDEN_ALLOWANCE_S + INSTALL_ANSWER_SLACK_S;

pub const START_PROGRAM_DEADLINE_S: u64 = 120;

pub const HOME_READ_DEADLINE_S: u64 = 30;
pub const HOME_WRITE_DEADLINE_S: u64 = 60;

const INSTALL_KIND: &str = "install";
const START_PROGRAM_KIND: &str = "start_program";
const RUN_JOB_KIND: &str = "run_job";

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
