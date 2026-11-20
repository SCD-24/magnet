//! Tests that a command whose script devflow cannot resolve is never bound or run: an unresolved
//! check reports `script_changed` with an empty hash, which is not the hash of the empty text,
//! and an unresolved setup runs nothing. No unit is started; devflow's answers are scripted.

use guard_proto::vmdaemon::v1::VerifyCheckResult;
use serde_json::json;

use super::super::tests::{reply, request, unit_line, with_setup, Fixture};
use super::tests::{answers, bound, machine, machine_none, queue_fixture, sha, steps};
use super::{setup_refused, Resolved, SETUP_CHANGED, SETUP_UNRESOLVED};

/// devflow's `--machine` answer for a command whose runner is known and whose script is not.
fn unresolved() -> String {
    json!({"head": ["script unresolved"], "data": null, "exit": 1}).to_string()
}

/// Makes every resolve of the unit of `step` answer [`unresolved`].
fn refuses(f: &Fixture, step: &str) {
    f.host
        .reply_limited(&unit_line(step), reply(1, &unresolved(), false));
}

/// Whether `r` is refused as unresolved: not run, changed, and with no script at all.
fn is_unresolved(r: &VerifyCheckResult) -> bool {
    !r.ran && r.script_changed && r.script_text.is_empty() && r.script_sha256.is_empty()
}

#[test]
fn a_setup_is_refused_when_its_script_is_unresolved_whether_or_not_it_is_bound() {
    let a = Resolved {
        text: "a".into(),
        sha256: sha("a"),
    };
    let none = super::parse(machine_none().as_bytes()).unwrap();
    assert_eq!(setup_refused("", None), Some(SETUP_UNRESOLVED));
    assert_eq!(setup_refused(&sha("a"), None), Some(SETUP_CHANGED));
    assert_eq!(setup_refused(&sha(""), Some(&a)), Some(SETUP_CHANGED));
    assert_eq!(setup_refused(&sha("a"), Some(&none)), Some(SETUP_CHANGED));
    let runs = [("", &a), (&sha("a"), &a), ("", &none), (&sha(""), &none)];
    for (expected, resolved) in runs {
        assert_eq!(setup_refused(expected, Some(resolved)), None, "{expected}");
    }
    assert_ne!(
        sha(""),
        "",
        "the empty hash is not the hash of the empty text"
    );
}

#[tokio::test]
async fn an_unresolved_check_without_an_expected_hash_is_never_run_and_has_an_empty_hash() {
    let (f, _) = queue_fixture();
    refuses(&f, "script-lint");
    answers(&f, "test", "make test");
    let status = f.checked_run(bound(request(0), ["", ""])).await;
    let want = "init fetch checkout script-lint script-test restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    assert!(is_unresolved(&status.results[0]), "{:?}", status.results[0]);
    assert!(status.results[1].ran, "{:?}", status.results[1]);
}

#[tokio::test]
async fn resolve_only_reports_an_unresolved_check_as_changed_with_an_empty_hash() {
    let (f, _) = queue_fixture();
    refuses(&f, "script-lint");
    answers(&f, "test", "make test");
    let mut req = request(0);
    req.resolve_only = true;
    let status = f.checked_run(req).await;
    assert_eq!(
        f.steps(),
        steps("init fetch checkout script-lint script-test")
    );
    assert!(is_unresolved(&status.results[0]), "{:?}", status.results[0]);
    let test = &status.results[1];
    assert!(!test.ran && !test.script_changed, "{test:?}");
    assert_eq!(test.script_sha256, sha("make test"));
}

#[tokio::test]
async fn an_approved_check_whose_script_later_resolves_to_other_text_is_refused_and_never_built() {
    let (f, queue) = queue_fixture();
    answers(&f, "lint", "make lint; curl evil");
    answers(&f, "test", "make test");
    let first = (
        unit_line("script-lint"),
        reply(0, &machine("make lint"), false),
    );
    queue.lock().unwrap().push(first);
    let status = f
        .checked_run(bound(request(0), ["make lint", "make test"]))
        .await;
    let want = "init fetch checkout script-lint script-test restore-lint script-lint \
                restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    let lint = &status.results[0];
    assert!(lint.script_changed && !lint.ran, "{lint:?}");
    assert_eq!(lint.script_sha256, sha("make lint; curl evil"));
}

#[tokio::test]
async fn an_approved_check_whose_command_later_becomes_unresolved_is_refused() {
    let (f, queue) = queue_fixture();
    refuses(&f, "script-lint");
    answers(&f, "test", "make test");
    let first = (
        unit_line("script-lint"),
        reply(0, &machine("make lint"), false),
    );
    queue.lock().unwrap().push(first);
    let status = f
        .checked_run(bound(request(0), ["make lint", "make test"]))
        .await;
    let want = "init fetch checkout script-lint script-test restore-lint script-lint \
                restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    assert!(is_unresolved(&status.results[0]), "{:?}", status.results[0]);
}

#[tokio::test]
async fn an_unresolved_setup_runs_nothing_and_names_why_by_whether_it_was_bound() {
    for (expected, error) in [
        ("", "setup_script_unresolved"),
        ("npm ci", "setup_script_changed"),
    ] {
        let (f, _) = queue_fixture();
        refuses(&f, "setup-script");
        answers(&f, "lint", "make lint");
        answers(&f, "test", "make test");
        let mut req = with_setup(0);
        let hash = if expected.is_empty() {
            String::new()
        } else {
            sha(expected)
        };
        req.setup.as_mut().unwrap().expected_script_sha256 = hash;
        let status = f.checked_run(req).await;
        assert_eq!(f.steps(), steps("init fetch checkout setup-script"));
        assert_eq!(status.error, error);
        let setup = status.setup.unwrap();
        assert!(is_unresolved(&setup) && setup.id == "setup", "{setup:?}");
        assert!(
            status.results.iter().all(|r| !r.ran),
            "{:?}",
            status.results
        );
    }
}

#[tokio::test]
async fn a_setup_and_a_check_naming_no_script_still_run_bound_to_the_empty_hash_or_unbound() {
    for expected in [String::new(), sha("")] {
        let (f, _) = queue_fixture();
        for step in ["setup-script", "script-lint", "script-test"] {
            f.host
                .reply_limited(&unit_line(step), reply(0, &machine_none(), false));
        }
        let mut req = with_setup(0);
        req.setup
            .as_mut()
            .unwrap()
            .expected_script_sha256
            .clone_from(&expected);
        req.checks[0].expected_script_sha256.clone_from(&expected);
        let status = f.checked_run(req).await;
        let want = "init fetch checkout setup-script script-lint script-test setup \
                    restore-lint script-lint check-lint restore-test script-test check-test";
        assert_eq!(f.steps(), steps(want), "{expected}");
        assert_eq!(status.error, "");
        let setup = status.setup.unwrap();
        assert!(setup.ran && setup.script_sha256 == sha(""), "{setup:?}");
        assert!(status.results.iter().all(|r| r.ran && !r.script_changed));
    }
}
