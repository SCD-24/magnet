//! A destination host with one trailing dot is the same host as its dotless form at every stage:
//! user and always-ask rules, grant domains, the destination gate, taint lift and the token host.
//! The host reaches the stages exactly as `api/decide.rs` builds it, from `parse_destination`.

use policy_guard::config::GateMode;
use policy_guard::eval::gate::gated_host;
use policy_guard::eval::{
    evaluate, parse_destination, taint_lift_host, AgentMode, Decision, EvalCtx, Grant, GrantMode,
    JudgeResult, Outcome, RiskClass, Rule, RuleMode, Scope, Stage, STAGE_ALWAYS_ASK, STAGE_GRANT,
    STAGE_HARD, STAGE_TAINT, STAGE_USER_RULES,
};
use serde_json::{json, Value};

/// The trailing-dot form of the blocked host.
const DOTTED: &str = "https://evil.com./x";
/// The dotless form of the blocked host.
const PLAIN: &str = "https://evil.com/x";
/// Both destinations, the dotless control first; each must be decided as `evil.com`.
const BOTH: [&str; 2] = [PLAIN, DOTTED];
/// A destination whose host ends in an empty DNS label (two trailing dots).
const DOUBLE_DOTTED: &str = "https://evil.com../x";

/// One evaluation input: the rules and the tool's allowed domains.
struct Case {
    rules: Vec<Rule>,
    domains: Vec<String>,
}

impl Case {
    /// The decision for `url`, with the host parsed the way `api/decide.rs` parses it.
    fn decide(&self, url: &str) -> Decision {
        let host = parse_destination(url, "GET").map(|d| d.host);
        let grant = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            actions: Some(every_test_actions()),
        };
        let ctx = ctx(url, host.as_deref(), &self.rules, &self.domains, &grant);
        evaluate(&ctx, JudgeResult::Allow)
    }
}

/// A read by a credential-less tool with an allowing grant and nothing else in the way.
fn ctx<'a>(
    url: &'a str,
    host: Option<&'a str>,
    rules: &'a [Rule],
    domains: &'a [String],
    grant: &'a Grant,
) -> EvalCtx<'a> {
    static NULL: Value = Value::Null;
    EvalCtx {
        agent_id: "AGENT",
        tool_ref: "web_fetch@1:fetch",
        destination: url,
        host,
        arguments: &NULL,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::Read,
        allowed_domains: domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(grant),
        rules,
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    }
}

/// A user-scope rule on `destination_host` = `pattern`.
fn host_rule(pattern: &str, mode: RuleMode, always_ask: bool) -> Rule {
    Rule {
        scope: Scope::User,
        scope_ref: None,
        conditions: json!({"destination_host": pattern}),
        mode,
        always_ask,
        expired: false,
    }
}

fn domains(list: &[&str]) -> Vec<String> {
    list.iter().map(|d| (*d).to_string()).collect()
}

#[test]
fn deny_rule_blocks_the_trailing_dot_host_under_a_wildcard_grant() {
    let case = Case {
        rules: vec![host_rule("evil.com", RuleMode::Deny, false)],
        domains: domains(&["*"]),
    };
    for url in BOTH {
        let want = Decision::block(STAGE_USER_RULES, "rule_deny");
        assert_eq!(case.decide(url), want, "{url}");
    }
}

#[test]
fn always_ask_rule_asks_for_the_trailing_dot_host() {
    let case = Case {
        rules: vec![host_rule("evil.com", RuleMode::Ask, true)],
        domains: domains(&["*"]),
    };
    for url in BOTH {
        let want = Decision::ask(STAGE_ALWAYS_ASK, "always_ask_rule");
        assert_eq!(case.decide(url), want, "{url}");
    }
}

#[test]
fn a_named_grant_domain_covers_the_trailing_dot_host() {
    let case = Case {
        rules: vec![],
        domains: domains(&["evil.com"]),
    };
    for url in BOTH {
        let want = Decision::allow(STAGE_GRANT, "grant_allow");
        assert_eq!(case.decide(url), want, "{url}");
    }
}

#[test]
fn a_named_grant_domain_still_fails_closed_for_another_host() {
    let case = Case {
        rules: vec![],
        domains: domains(&["evil.com"]),
    };
    for url in ["https://notevil.com./x", "https://evil.com.evil.net/x"] {
        assert_eq!(case.decide(url).outcome, Outcome::Block, "{url}");
    }
    let star_dot = Case {
        rules: vec![],
        domains: domains(&["*."]),
    };
    for url in BOTH {
        assert_eq!(star_dot.decide(url).outcome, Outcome::Block, "{url}");
    }
}

#[test]
fn a_rule_and_a_grant_domain_stored_with_a_trailing_dot_still_match() {
    let deny = Case {
        rules: vec![host_rule("evil.com.", RuleMode::Deny, false)],
        domains: domains(&["*"]),
    };
    let granted = Case {
        rules: vec![],
        domains: domains(&["evil.com."]),
    };
    for url in BOTH {
        assert_eq!(deny.decide(url).outcome, Outcome::Block, "{url}");
        assert_eq!(granted.decide(url).outcome, Outcome::Allow, "{url}");
    }
}

#[test]
fn token_gate_and_taint_see_the_dotless_host() {
    let grant = Grant {
        mode: GrantMode::Allow,
        limits: Value::Null,
        actions: Some(every_test_actions()),
    };
    for url in BOTH {
        let host = parse_destination(url, "POST").map(|d| d.host);
        assert_eq!(host.as_deref(), Some("evil.com"), "{url}");
        let mut c = ctx(url, host.as_deref(), &[], &[], &grant);
        let waiting = Stage::NeedsJudge(Decision::allow(STAGE_GRANT, "grant_allow"));
        assert_eq!(gated_host(&c, &waiting).as_deref(), Some("evil.com"));
        c.risk = RiskClass::WriteReversible;
        let ask = Decision::ask(STAGE_TAINT, "tainted_input");
        let lifted = taint_lift_host(GateMode::Enforce, &c, &ask);
        assert_eq!(lifted.as_deref(), Some("evil.com"), "{url}");
    }
}

#[test]
fn ip_literals_ports_and_bracketed_hosts_are_unchanged() {
    let cases = [
        ("https://10.0.0.1/x", Some(("10.0.0.1", 443))),
        ("http://10.0.0.1:8080/x", Some(("10.0.0.1", 8080))),
        ("https://Evil.com.:8443/x", Some(("evil.com", 8443))),
        (
            "https://xn--bcher-kva.example/x",
            Some(("xn--bcher-kva.example", 443)),
        ),
        ("https://[::1]/x", None),
        ("https://./x", None),
    ];
    for (url, want) in cases {
        let got = parse_destination(url, "GET").map(|d| (d.host, d.port));
        let got = got.as_ref().map(|(h, p)| (h.as_str(), *p));
        assert_eq!(got, want, "{url}");
    }
}

#[test]
fn deny_rule_cannot_be_bypassed_with_two_trailing_dots() {
    let case = Case {
        rules: vec![host_rule("evil.com", RuleMode::Deny, false)],
        domains: domains(&["*"]),
    };
    let want = Decision::block(STAGE_HARD, "destination_invalid");
    assert_eq!(case.decide(DOUBLE_DOTTED), want);
}

#[test]
fn always_ask_rule_cannot_be_bypassed_with_two_trailing_dots() {
    let case = Case {
        rules: vec![host_rule("evil.com", RuleMode::Ask, true)],
        domains: domains(&["*"]),
    };
    let want = Decision::block(STAGE_HARD, "destination_invalid");
    assert_eq!(case.decide(DOUBLE_DOTTED), want);
}

#[test]
fn an_empty_trailing_label_is_not_a_host() {
    for url in [DOUBLE_DOTTED, "https://evil.com.../x", "https://../x"] {
        assert!(parse_destination(url, "GET").is_none(), "{url}");
    }
    for url in BOTH {
        let host = parse_destination(url, "GET").map(|d| d.host);
        assert_eq!(host.as_deref(), Some("evil.com"), "{url}");
    }
}

/// Every action name these tests propose: a grant without an action list covers none (#830).
fn every_test_actions() -> Vec<String> {
    [
        "fetch",
        "create_issue",
        "lookup",
        "run_job",
        "exec",
        "start_program",
    ]
    .map(String::from)
    .to_vec()
}
