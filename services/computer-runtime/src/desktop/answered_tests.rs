//! Only an answer of the daemon's own says a start can land no more. tonic's client makes the same
//! codes from HTTP/2 errors, which say nothing about the input.

use tonic::Status;

use super::daemon_answered_failure;

#[test]
fn only_the_daemons_own_messages_count_as_its_answer() {
    const H2_ERROR: &str = "h2 protocol error: reset";
    let cases = [
        (Status::internal("desktop_failed"), true),
        (Status::permission_denied("caller_not_allowed"), true),
        (Status::internal(H2_ERROR), false),
        (Status::permission_denied(H2_ERROR), false),
    ];
    for (status, answered) in cases {
        assert_eq!(daemon_answered_failure(&status), answered, "{status:?}");
    }
}
