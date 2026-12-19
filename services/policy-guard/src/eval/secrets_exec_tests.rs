//! Tests of the `exec` with `with_secret` checks, which need no database.

use serde_json::json;

use super::*;
use crate::eval::Outcome;

const AGENT: &str = "01HZX0000000000000000000AA";
const OTHER: &str = "01HZX0000000000000000000BB";

fn secret(status: &str, agents: &[&str], ask: bool) -> UserSecret {
    UserSecret {
        host: "api.example.com".into(),
        status: status.into(),
        path_prefixes: Vec::new(),
        agent_ids: agents.iter().map(ToString::to_string).collect(),
        ask_each_time: ask,
        allow_unattended: false,
    }
}

fn reason(d: Decision) -> String {
    assert_eq!(d.outcome, Outcome::Block);
    d.reason
}

#[test]
fn with_secret_is_read_only_as_a_secret_name() {
    let name = |v: Value| with_secret(&json!({"command": "ls", "with_secret": v}));
    assert_eq!(with_secret(&json!({"command": "ls"})), WithSecret::Absent);
    assert_eq!(with_secret(&json!([1])), WithSecret::Absent);
    assert_eq!(name(json!("gh-token")), WithSecret::Name("gh-token".into()));
    for bad in [
        json!(""),
        json!("Upper"),
        json!("a b"),
        json!("a_b"),
        json!("x".repeat(41)),
        json!(["gh"]),
        json!(7),
        json!(null),
        json!(true),
        json!({"name": "gh"}),
    ] {
        assert_eq!(name(bad.clone()), WithSecret::Invalid, "{bad}");
    }
    assert_eq!(
        name(json!("x".repeat(40))),
        WithSecret::Name("x".repeat(40))
    );
}

#[test]
fn only_exec_may_carry_a_secret_and_every_other_command_action_is_refused() {
    assert!(is_exec("computer@1:exec"));
    assert!(is_exec("computer@2:exec"));
    for refused in [
        "computer@1:run_job",
        "computer@1:start_program",
        "computer@1:exec_root",
    ] {
        assert!(!is_exec(refused), "{refused}");
        assert!(is_unsupported_command(refused), "{refused}");
    }
    for other in [
        "computer@1:click",
        "secrets@1:send",
        "files@1:read",
        "bogus",
    ] {
        assert!(!is_exec(other), "{other}");
        assert!(!is_unsupported_command(other), "{other}");
    }
    assert_eq!(reason(not_supported()), REASON_NOT_SUPPORTED);
}

#[test]
fn the_window_lasts_the_timeout_plus_a_grace_and_never_more_than_ten_minutes() {
    let ttl = |t: Value| window_ttl(&json!({"command": "ls", "timeout_s": t}));
    assert_eq!(ttl(json!(1)), Some(31));
    assert_eq!(ttl(json!(60)), Some(90));
    assert_eq!(ttl(json!(570)), Some(600));
    assert_eq!(ttl(json!(600)), Some(MAX_WINDOW_SECS));
    for bad in [
        json!(0),
        json!(-5),
        json!(601),
        json!(1.5),
        json!("60"),
        json!(null),
    ] {
        assert_eq!(ttl(bad.clone()), None, "{bad}");
    }
    assert_eq!(window_ttl(&json!({"command": "ls"})), None, "no timeout");
    assert_eq!(window_ttl(&json!(["x"])), None);
}

#[test]
fn a_secret_that_is_missing_revoked_or_not_set_is_reported_as_such() {
    let check = |s: Option<&UserSecret>| check_secret(AGENT, s).map_err(reason);
    assert_eq!(check(None), Err(REASON_NOT_FOUND.into()));
    assert_eq!(
        check(Some(&secret("revoked", &[AGENT], false))),
        Err(REASON_REVOKED.into())
    );
    assert_eq!(
        check(Some(&secret("pending", &[AGENT], false))),
        Err(REASON_NOT_SET.into())
    );
    // Revoked is reported before attachment, as for a send.
    assert_eq!(
        check(Some(&secret("revoked", &[OTHER], false))),
        Err(REASON_REVOKED.into())
    );
}

#[test]
fn another_agents_secret_says_only_that_it_is_not_attached() {
    let other = secret("set", &[OTHER], false);
    assert_eq!(
        reason(check_secret(AGENT, Some(&other)).unwrap_err()),
        REASON_NOT_ATTACHED
    );
    let asking = secret("set", &[OTHER], true);
    assert_eq!(
        reason(check_secret(AGENT, Some(&asking)).unwrap_err()),
        REASON_NOT_ATTACHED,
        "attachment is checked before the ask-each-time block"
    );
}

#[test]
fn a_ticked_secret_needs_a_window_and_a_secret_with_no_agents_is_nobodys() {
    assert_eq!(
        check_secret(AGENT, Some(&secret("set", &[AGENT], false))),
        Ok(Need::Window)
    );
    assert_eq!(
        check_secret(AGENT, Some(&secret("set", &[OTHER, AGENT], false))),
        Ok(Need::Window)
    );
    assert_eq!(
        check_secret(AGENT, Some(&secret("set", &[], false))).map_err(reason),
        Err(REASON_NOT_ATTACHED.to_owned()),
        "no agents ticked is no agent, not every agent"
    );
}

#[test]
fn an_ask_each_time_secret_needs_an_approval_whoever_it_lists() {
    for agents in [&[AGENT][..], &[OTHER, AGENT][..]] {
        let asking = secret("set", agents, true);
        assert_eq!(
            check_secret(AGENT, Some(&asking)),
            Ok(Need::Approval),
            "{agents:?}"
        );
    }
    let nobody = secret("set", &[], true);
    assert_eq!(
        check_secret(AGENT, Some(&nobody)).map_err(reason),
        Err(REASON_NOT_ATTACHED.to_owned())
    );
}

#[test]
fn an_ask_each_time_secret_still_fails_the_plain_checks_first() {
    for (status, why) in [("revoked", REASON_REVOKED), ("pending", REASON_NOT_SET)] {
        let asking = secret(status, &[AGENT], true);
        assert_eq!(reason(check_secret(AGENT, Some(&asking)).unwrap_err()), why);
    }
}

/// A set secret that lists the agent, with the owner's `allow_unattended` as given.
fn allowing(allow: bool) -> UserSecret {
    UserSecret {
        allow_unattended: allow,
        ..secret("set", &[AGENT], false)
    }
}

#[test]
fn a_routine_may_use_only_a_secret_the_owner_allowed_for_unattended_runs() {
    assert!(unattended_allowed(AGENT, Some(&allowing(true))));
    assert!(
        !unattended_allowed(AGENT, Some(&allowing(false))),
        "off by default"
    );
    assert!(!unattended_allowed(AGENT, None), "no such secret");
}

#[test]
fn an_allowed_secret_still_fails_every_plain_check_for_a_routine() {
    let allowed = |s: UserSecret| unattended_allowed(AGENT, Some(&s));
    for status in ["revoked", "pending"] {
        let s = UserSecret {
            status: status.into(),
            ..allowing(true)
        };
        assert!(!allowed(s), "{status}");
    }
    let other = UserSecret {
        agent_ids: vec![OTHER.into()],
        ..allowing(true)
    };
    assert!(!allowed(other), "not attached to this agent");
    let nobody = UserSecret {
        agent_ids: Vec::new(),
        ..allowing(true)
    };
    assert!(!allowed(nobody), "no agent ticked is nobody's");
}

#[test]
fn ask_each_time_wins_over_allow_unattended_even_if_a_row_held_both() {
    // The table forbids the pair; a row that somehow held it must still not pass unattended.
    let both = UserSecret {
        ask_each_time: true,
        ..allowing(true)
    };
    assert!(!unattended_allowed(AGENT, Some(&both)));
}

#[test]
fn every_open_outcome_has_one_answer_and_only_yes_passes() {
    assert_eq!(refused(Opened::Yes), None);
    let reasons = [
        (Opened::NoSuchSecret, REASON_NOT_FOUND),
        (Opened::AlreadyOpen, REASON_BUSY),
        (Opened::ExecEnded, REASON_EXEC_ENDED),
    ];
    for (opened, want) in reasons {
        assert_eq!(
            reason(refused(opened).expect("a block")),
            want,
            "{opened:?}"
        );
    }
}

#[test]
fn the_blocks_are_hard_rule_blocks_with_the_documented_reasons() {
    for (d, want) in [
        (invalid(), REASON_INVALID),
        (sub_agent(), REASON_SUB_AGENT),
        (routine(), REASON_ROUTINE),
        (no_computer(), REASON_NO_COMPUTER),
    ] {
        assert_eq!(d.stage, STAGE_HARD);
        assert_eq!(reason(d), want);
    }
}
