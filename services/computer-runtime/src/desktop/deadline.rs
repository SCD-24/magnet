//! Deadlines of the `AgentInput` calls from the computer runtime to a VM daemon. Installs can
//! take minutes, so only the `install` kind gets one; every other kind keeps its call unbounded.

use std::future::Future;
use std::time::Duration;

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

const INSTALL_KIND: &str = "install";

/// The deadline of an `AgentInput` of `kind`; `None` when that kind has none.
#[must_use]
pub fn input_deadline(kind: &str) -> Option<Duration> {
    (kind == INSTALL_KIND)
        .then(|| Duration::from_secs(INSTALL_TIMEOUT_S + INSTALL_DEADLINE_MARGIN_S))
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
    fn only_install_has_a_deadline_and_it_is_the_timeout_plus_margin() {
        assert_eq!(
            input_deadline("install"),
            Some(Duration::from_secs(
                INSTALL_TIMEOUT_S + INSTALL_DEADLINE_MARGIN_S
            ))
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
        ] {
            assert_eq!(input_deadline(kind), None, "{kind}");
        }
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
