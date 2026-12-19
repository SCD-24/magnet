//! Tests of the `secrets@1:send` checks, which need no database.

use serde_json::json;

use super::*;
use crate::eval::Outcome;

const AGENT: &str = "01HZX0000000000000000000AA";
const OTHER: &str = "01HZX0000000000000000000BB";
const URL: &str = "https://api.example.com/v1/items";

fn args(url: &str) -> SendArgs {
    let value = json!({"secret": "gh", "method": "GET", "url": url});
    parse_args(&value).expect("valid arguments")
}

fn call<'a>(url: &'a str, cred: &'a str) -> Call<'a> {
    Call {
        agent_id: AGENT,
        is_sub_agent: false,
        credential_handle: cred,
        destination: url,
    }
}

fn secret(host: &str, prefixes: &[&str], agents: &[&str]) -> UserSecret {
    UserSecret {
        host: host.into(),
        status: "set".into(),
        path_prefixes: prefixes.iter().map(ToString::to_string).collect(),
        agent_ids: agents.iter().map(ToString::to_string).collect(),
        ask_each_time: false,
        allow_unattended: false,
    }
}

fn reason(d: Option<Decision>) -> String {
    let d = d.expect("a BLOCK");
    assert_eq!(d.outcome, Outcome::Block);
    assert_eq!(d.stage, STAGE_HARD);
    d.reason
}

#[test]
fn only_the_exact_send_ref_is_a_send_and_it_is_not_worker_executed() {
    assert!(is_secrets_send("secrets@1:send"));
    for other in [
        "secrets@1:request",
        "secrets@1:list",
        "secrets@2:send",
        "secrets@1:send ",
    ] {
        assert!(!is_secrets_send(other), "{other}");
    }
    assert!(!super::super::is_worker_executed("secrets@1:send"));
    assert!(super::super::is_worker_executed("secrets@1:request"));
    assert!(super::super::is_worker_executed("secrets@1:list"));
}

#[test]
fn arguments_are_read_strictly() {
    let ok = json!({"secret": "gh", "method": "POST", "url": URL, "body": {"a": 1}});
    let parsed = parse_args(&ok).unwrap();
    assert_eq!(parsed.cred(), "user.gh");
    assert_eq!(parsed.body_bytes(), br#"{"a":1}"#);
    let get = args(URL);
    assert_eq!(get.body_bytes(), Vec::<u8>::new());
    let bad = [
        json!({"secret": "gh", "method": "GET"}),
        json!({"secret": "gh", "method": "PUT", "url": URL}),
        json!({"secret": "gh", "method": "get", "url": URL}),
        json!({"secret": "GH", "method": "GET", "url": URL}),
        json!({"secret": "g h", "method": "GET", "url": URL}),
        json!({"secret": "", "method": "GET", "url": URL}),
        json!({"secret": "a".repeat(41), "method": "GET", "url": URL}),
        json!({"secret": "gh", "method": "GET", "url": URL, "body": {}}),
        json!({"secret": "gh", "method": "POST", "url": URL, "body": "x"}),
        json!({"secret": "gh", "method": "GET", "url": URL, "headers": {}}),
        json!({"secret": "gh", "method": "GET", "url": ""}),
        json!({"secret": 1, "method": "GET", "url": URL}),
        json!([]),
    ];
    for value in bad {
        assert_eq!(parse_args(&value), None, "{value}");
    }
}

#[test]
fn the_call_must_agree_with_its_own_arguments() {
    let a = || Some(args(URL));
    assert!(check_call(&call(URL, ""), a()).is_ok());
    assert!(check_call(&call(URL, "user.gh"), a()).is_ok());
    let wrong = check_call(&call(URL, "user.other"), a()).unwrap_err();
    assert_eq!(wrong.reason, REASON_CREDENTIAL_MISMATCH);
    let wrong = check_call(&call(URL, "conn.x"), a()).unwrap_err();
    assert_eq!(wrong.reason, REASON_CREDENTIAL_MISMATCH);
    let wrong = check_call(&call("https://api.example.com/other", ""), a()).unwrap_err();
    assert_eq!(wrong.reason, REASON_DESTINATION_MISMATCH);
    assert_eq!(
        check_call(&call(URL, ""), None).unwrap_err().reason,
        REASON_INVALID
    );
    let mut sub = call(URL, "");
    sub.is_sub_agent = true;
    assert_eq!(check_call(&sub, a()).unwrap_err().reason, REASON_SUB_AGENT);
}

#[test]
fn only_plain_https_on_the_default_port_is_sent() {
    // Well formed, but not HTTPS on 443: a specific reason, so the model can fix the call.
    for url in [
        "http://api.example.com/v1",
        "http://api.example.com:443/v1",
        "https://api.example.com:8443/v1",
        "https://api.example.com:80/v1",
    ] {
        let got = check_call(&call(url, ""), Some(args(url))).unwrap_err();
        assert_eq!(got.reason, REASON_HTTPS_ONLY, "{url}");
    }
    // Not a URL the Guard can read at all stays the generic reason.
    for url in [
        "ftp://api.example.com/v1",
        "api.example.com/v1",
        "https:///v1",
    ] {
        let got = check_call(&call(url, ""), Some(args(url))).unwrap_err();
        assert_eq!(got.reason, REASON_INVALID, "{url}");
    }
    assert!(check_call(
        &call("https://api.example.com:443/v1", ""),
        Some(args("https://api.example.com:443/v1"))
    )
    .is_ok());
}

#[test]
fn a_missing_revoked_or_unset_secret_is_blocked_with_its_own_reason() {
    let (a, c) = (args(URL), call(URL, ""));
    assert_eq!(reason(check_secret(&c, &a, None)), REASON_NOT_FOUND);
    for (status, want) in [
        ("revoked", REASON_REVOKED),
        ("pending", REASON_NOT_SET),
        ("", REASON_NOT_SET),
    ] {
        let mut s = secret("api.example.com", &[], &[AGENT]);
        s.status = status.into();
        assert_eq!(reason(check_secret(&c, &a, Some(&s))), want, "{status}");
    }
}

#[test]
fn only_an_attached_agent_may_send_and_a_secret_with_no_agents_is_nobodys() {
    let (a, c) = (args(URL), call(URL, ""));
    let nobody = secret("api.example.com", &[], &[]);
    assert_eq!(
        reason(check_secret(&c, &a, Some(&nobody))),
        REASON_NOT_ATTACHED
    );
    assert!(check_secret(
        &c,
        &a,
        Some(&secret("api.example.com", &[], &[OTHER, AGENT]))
    )
    .is_none());
    let others = secret("api.example.com", &[], &[OTHER]);
    assert_eq!(
        reason(check_secret(&c, &a, Some(&others))),
        REASON_NOT_ATTACHED
    );
}

#[test]
fn another_agents_secret_never_says_anything_about_its_host() {
    // The agent is not attached: the host mismatch must not show, or it would learn the host.
    let a = args("https://elsewhere.example.org/x");
    let c = call("https://elsewhere.example.org/x", "");
    let s = secret("api.example.com", &["/v1"], &[OTHER]);
    assert_eq!(reason(check_secret(&c, &a, Some(&s))), REASON_NOT_ATTACHED);
}

#[test]
fn the_url_must_be_on_the_secrets_host() {
    let s = secret("api.example.com", &[], &[AGENT]);
    for url in [
        "https://evil.example.org/v1",
        "https://api.example.com.evil.org/v1",
        "https://sub.api.example.com/v1",
        "https://example.com/v1",
    ] {
        let (a, c) = (args(url), call(url, ""));
        assert_eq!(
            reason(check_secret(&c, &a, Some(&s))),
            REASON_HOST_MISMATCH,
            "{url}"
        );
    }
    // Case and the root dot do not change the host.
    for url in ["https://API.Example.com./v1", "https://api.example.com/v1"] {
        let (a, c) = (args(url), call(url, ""));
        assert!(check_secret(&c, &a, Some(&s)).is_none(), "{url}");
    }
}

#[test]
fn the_path_must_sit_under_a_prefix_on_whole_segments() {
    let s = secret("api.example.com", &["/repos/acme/app", "/user"], &[AGENT]);
    let allowed = [
        "https://api.example.com/repos/acme/app",
        "https://api.example.com/repos/acme/app/",
        "https://api.example.com/repos/acme/app/pulls?state=open",
        "https://api.example.com/repos/acme/app#frag",
        "https://api.example.com/user",
        "https://api.example.com/user/keys",
    ];
    for url in allowed {
        let (a, c) = (args(url), call(url, ""));
        assert!(check_secret(&c, &a, Some(&s)).is_none(), "{url}");
    }
    let refused = [
        "https://api.example.com/",
        "https://api.example.com",
        "https://api.example.com/repos/acme/application",
        "https://api.example.com/repos/acme",
        "https://api.example.com/repos/acme/other/pulls",
        "https://api.example.com/users",
        "https://api.example.com/repos/acme/app/../other",
        "https://api.example.com/repos/acme/app/%2e%2E/other",
        "https://api.example.com/repos/acme/app%2f..%2fother",
        "https://api.example.com/repos/acme/app%5c..",
        "https://api.example.com/repos//acme/app",
        "https://api.example.com/x/repos/acme/app",
        "https://api.example.com/other?next=/repos/acme/app",
    ];
    for url in refused {
        let (a, c) = (args(url), call(url, ""));
        assert_eq!(
            reason(check_secret(&c, &a, Some(&s))),
            REASON_PREFIX_MISMATCH,
            "{url}"
        );
    }
}

#[test]
fn a_secret_without_prefixes_covers_the_whole_host() {
    let s = secret("api.example.com", &[], &[AGENT]);
    for url in [
        "https://api.example.com",
        "https://api.example.com/",
        "https://api.example.com/a/b",
    ] {
        let (a, c) = (args(url), call(url, ""));
        assert!(check_secret(&c, &a, Some(&s)).is_none(), "{url}");
    }
}

#[test]
fn github_paths_are_case_insensitive_and_other_hosts_are_not() {
    let gh = secret("api.github.com", &["/repos/acme/app"], &[AGENT]);
    let url = "https://api.github.com/repos/ACME/App/pulls";
    assert!(check_secret(&call(url, ""), &args(url), Some(&gh)).is_none());
    let other = secret("api.example.com", &["/repos/acme/app"], &[AGENT]);
    let url = "https://api.example.com/repos/ACME/App/pulls";
    let got = check_secret(&call(url, ""), &args(url), Some(&other));
    assert_eq!(reason(got), REASON_PREFIX_MISMATCH);
}

#[test]
fn the_send_checks_run_only_for_a_grant_that_covers_the_action() {
    use crate::eval::Grant;
    let grant = |mode, actions: Option<&[&str]>| Grant {
        mode,
        limits: json!({}),
        actions: actions.map(|a| a.iter().map(ToString::to_string).collect()),
    };
    let r = SECRETS_SEND_REF;
    assert!(grant_allows(
        Some(&grant(GrantMode::Allow, Some(&["send"]))),
        r
    ));
    assert!(grant_allows(
        Some(&grant(GrantMode::Approve, Some(&["send", "list"]))),
        r
    ));
    assert!(!grant_allows(
        Some(&grant(GrantMode::Deny, Some(&["send"]))),
        r
    ));
    assert!(!grant_allows(
        Some(&grant(GrantMode::Allow, Some(&["list"]))),
        r
    ));
    assert!(!grant_allows(Some(&grant(GrantMode::Allow, None)), r));
    assert!(!grant_allows(None, r));
}

#[test]
fn an_ask_each_time_use_asks_the_user_and_an_unattended_one_is_refused() {
    let asked = ask_each_time(false);
    assert_eq!(
        (asked.outcome, asked.stage.as_str(), asked.reason.as_str()),
        (Outcome::Ask, STAGE_HARD, "secret_ask_each_time")
    );
    let refused = ask_each_time(true);
    assert_eq!(
        (refused.outcome, refused.reason.as_str()),
        (Outcome::Block, "unattended_secret_ask")
    );
    assert_eq!(refused.stage, STAGE_HARD);
}
