//! Tests of the pull-request stage: the approval table, the gate rule, `stricter` and the
//! repository key read from a call's arguments.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::pr::{
    approval_stage, dev_call, gate_rule, stricter, BranchGate, DevCall, DevInfo, PrChoice, PrCtx,
    PrRole, PrStage, REASON_GATE_NOT_PASSED, REASON_GATE_NO_PLAN, REASON_PR_APPROVAL,
    REASON_PR_ARGS_UNREADABLE, REASON_PR_NEEDS_USER, STAGE_PR,
};
use super::{Decision, Outcome};

const HOST: &str = "code.example.org";
const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

fn ask(ask_once: bool) -> PrStage {
    PrStage {
        decision: Decision::ask(STAGE_PR, REASON_PR_APPROVAL),
        ask_once,
    }
}

fn needs_user() -> PrStage {
    PrStage {
        decision: Decision::block(STAGE_PR, REASON_PR_NEEDS_USER),
        ask_once: false,
    }
}

/// Every context: the six facts as the bits of `0..64`.
fn contexts() -> impl Iterator<Item = PrCtx> {
    (0u8..64).map(|bits| PrCtx {
        approved: bits & 1 != 0,
        skip_all: bits & 2 != 0,
        unattended: bits & 4 != 0,
        gate_passed: bits & 8 != 0,
        gate_acked: bits & 16 != 0,
        head_verified: bits & 32 != 0,
    })
}

const CHOICES: [Option<PrChoice>; 3] = [None, Some(PrChoice::Ask), Some(PrChoice::Auto)];

/// The owner's rules, written as a list of cases in the order the decision states them.
fn expected(role: PrRole, choice: Option<PrChoice>, c: PrCtx) -> Option<PrStage> {
    let open = role == PrRole::OpenPr;
    let unset = choice.is_none() || (!open && choice == Some(PrChoice::Auto));
    let auto_lets_through =
        open && choice == Some(PrChoice::Auto) && c.gate_passed && !c.gate_acked && c.head_verified;
    if c.unattended && !open {
        Some(needs_user())
    } else if c.approved || auto_lets_through {
        None
    } else if c.unattended && unset {
        Some(needs_user())
    } else {
        Some(ask(open && c.skip_all && unset))
    }
}

#[test]
fn the_full_approval_table_matches_the_rules() {
    for role in [PrRole::OpenPr, PrRole::MergePr] {
        for choice in CHOICES {
            for ctx in contexts() {
                let got = approval_stage(role, choice, ctx);
                assert_eq!(
                    got,
                    expected(role, choice, ctx),
                    "{role:?} {choice:?} {ctx:?}"
                );
            }
        }
    }
}

#[test]
fn a_merge_is_never_let_through_unless_approved() {
    for choice in CHOICES {
        for ctx in contexts() {
            let got = approval_stage(PrRole::MergePr, choice, ctx);
            assert_eq!(
                got.is_none(),
                ctx.approved && !ctx.unattended,
                "{choice:?} {ctx:?}"
            );
        }
    }
}

#[test]
fn an_approved_unattended_merge_is_blocked_for_every_choice() {
    for choice in CHOICES {
        let ctx = PrCtx {
            approved: true,
            unattended: true,
            ..PrCtx::default()
        };
        assert_eq!(
            approval_stage(PrRole::MergePr, choice, ctx),
            Some(needs_user())
        );
    }
}

#[test]
fn an_unattended_merge_is_blocked_for_every_choice_and_switch() {
    for choice in CHOICES {
        for skip_all in [false, true] {
            let ctx = PrCtx {
                unattended: true,
                skip_all,
                gate_passed: true,
                head_verified: true,
                ..PrCtx::default()
            };
            assert_eq!(
                approval_stage(PrRole::MergePr, choice, ctx),
                Some(needs_user())
            );
        }
    }
}

#[test]
fn auto_stored_for_a_merge_behaves_as_unset() {
    for ctx in contexts() {
        let auto = approval_stage(PrRole::MergePr, Some(PrChoice::Auto), ctx);
        assert_eq!(auto, approval_stage(PrRole::MergePr, None, ctx), "{ctx:?}");
    }
}

#[test]
fn auto_lets_an_open_through_only_on_a_verified_unacknowledged_pass() {
    let verified = PrCtx {
        gate_passed: true,
        head_verified: true,
        ..PrCtx::default()
    };
    assert_eq!(
        approval_stage(PrRole::OpenPr, Some(PrChoice::Auto), verified),
        None
    );
    let unverified = PrCtx {
        head_verified: false,
        ..verified
    };
    assert_eq!(
        approval_stage(PrRole::OpenPr, Some(PrChoice::Auto), unverified),
        Some(ask(false))
    );
    let acked = PrCtx {
        gate_acked: true,
        ..verified
    };
    assert_eq!(
        approval_stage(PrRole::OpenPr, Some(PrChoice::Auto), acked),
        Some(ask(false))
    );
}

#[test]
fn skip_all_with_an_unset_open_asks_once_and_never_lifts() {
    let ctx = PrCtx {
        skip_all: true,
        ..PrCtx::default()
    };
    assert_eq!(approval_stage(PrRole::OpenPr, None, ctx), Some(ask(true)));
    assert_eq!(
        approval_stage(PrRole::OpenPr, Some(PrChoice::Ask), ctx),
        Some(ask(false))
    );
    assert_eq!(approval_stage(PrRole::MergePr, None, ctx), Some(ask(false)));
}

#[test]
fn choices_parse_and_unknown_values_are_unset() {
    assert_eq!(PrChoice::parse(Some("ask")), Some(PrChoice::Ask));
    assert_eq!(PrChoice::parse(Some("auto")), Some(PrChoice::Auto));
    assert_eq!(PrChoice::parse(Some("always")), None);
    assert_eq!(PrChoice::parse(None), None);
    assert_eq!(PrRole::parse("open_pr"), Some(PrRole::OpenPr));
    assert_eq!(PrRole::parse("merge_pr"), Some(PrRole::MergePr));
    assert_eq!(PrRole::parse(""), None);
}

fn open(repo_key: Option<&str>, branch: Option<&str>) -> DevCall {
    DevCall {
        role: PrRole::OpenPr,
        repo_key: repo_key.map(str::to_string),
        branch: branch.map(str::to_string),
    }
}

fn gate(required: bool, plan: bool, state: Option<&str>) -> BranchGate {
    BranchGate {
        required,
        plan_id: plan.then(|| "01HZX0000000000000000000PA".to_string()),
        gate_state: state.map(str::to_string),
        gate_commit: state.map(|_| COMMIT.to_string()),
        ..BranchGate::default()
    }
}

#[test]
fn the_gate_rule_blocks_an_open_only_while_the_gate_is_required() {
    let readable = open(Some("code.example.org/a/b"), Some("feature"));
    let block = |reason| Some(Decision::block(STAGE_PR, reason));
    let cases = [
        (
            open(None, Some("f")),
            gate(true, true, Some("passed")),
            block(REASON_PR_ARGS_UNREADABLE),
        ),
        (
            open(Some("k"), None),
            gate(true, false, None),
            block(REASON_PR_ARGS_UNREADABLE),
        ),
        (
            readable.clone(),
            gate(true, false, None),
            block(REASON_GATE_NO_PLAN),
        ),
        (
            readable.clone(),
            gate(true, true, None),
            block(REASON_GATE_NOT_PASSED),
        ),
        (
            readable.clone(),
            gate(true, true, Some("failed")),
            block(REASON_GATE_NOT_PASSED),
        ),
        (
            readable.clone(),
            gate(true, true, Some("needs_ack")),
            block(REASON_GATE_NOT_PASSED),
        ),
        (
            readable.clone(),
            gate(true, true, Some("stale")),
            block(REASON_GATE_NOT_PASSED),
        ),
        (readable.clone(), gate(true, true, Some("passed")), None),
        (open(None, None), gate(false, false, None), None),
        (readable.clone(), gate(false, false, None), None),
        (readable.clone(), gate(false, true, Some("failed")), None),
    ];
    for (call, facts, want) in cases {
        assert_eq!(gate_rule(&call, &facts, true), want, "{call:?} {facts:?}");
    }
    let merge = DevCall {
        role: PrRole::MergePr,
        repo_key: None,
        branch: None,
    };
    assert_eq!(gate_rule(&merge, &gate(true, false, None), true), None);
}

#[test]
fn stricter_takes_block_over_ask_over_allow_and_the_pipeline_reason_of_two_blocks() {
    let pr = |o: Outcome| Decision {
        outcome: o,
        stage: STAGE_PR.into(),
        reason: "pr".into(),
    };
    let pipe = |o: Outcome| Decision {
        outcome: o,
        stage: "hard_rules".into(),
        reason: "pipeline".into(),
    };
    let (allow, ask, block) = (Outcome::Allow, Outcome::Ask, Outcome::Block);
    let cases = [
        (allow, allow, pipe(allow)),
        (allow, ask, pipe(ask)),
        (allow, block, pipe(block)),
        (ask, allow, pr(ask)),
        (ask, ask, pr(ask)),
        (ask, block, pipe(block)),
        (block, allow, pr(block)),
        (block, ask, pr(block)),
        (block, block, pipe(block)),
    ];
    for (a, b, want) in cases {
        assert_eq!(stricter(pr(a), pipe(b)), want, "{a:?} {b:?}");
    }
}

fn info(role: &str) -> DevInfo {
    let args = [
        ("owner", "org"),
        ("repo", "name"),
        ("head", "from"),
        ("number", "n"),
    ];
    let dev_args: HashMap<String, String> = args
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    DevInfo::new(role, dev_args, HOST.into(), false).unwrap()
}

fn key_of(host: &str, args: &Value) -> Option<String> {
    let mut i = info("open_pr");
    i.code_web_host = host.into();
    dev_call(&i, args).repo_key
}

/// The same keys `repoKey` in `packages/api-contract/src/plan.ts` gives the https remote of each
/// repository (`plan.test.ts` pins the first and the port vectors).
#[test]
fn the_repo_key_is_the_one_repo_key_gives_the_https_remote() {
    let vectors = [
        (
            "Example.org",
            "Team",
            "App.git",
            Some("example.org/Team/App"),
        ),
        ("example.org:8443", "a", "b", Some("example.org:8443/a/b")),
        ("example.org:443", "a", "b", Some("example.org/a/b")),
        ("local", "org", "repo", Some("local/org/repo")),
        ("LOCAL:8080", "org", "repo", None),
        (HOST, "o", "r.git.git", Some("code.example.org/o/r.git")),
        (HOST, "o", ".git", None),
    ];
    for (host, owner, repo, want) in vectors {
        let args = json!({"org": owner, "name": repo});
        assert_eq!(
            key_of(host, &args).as_deref(),
            want,
            "{host} {owner} {repo}"
        );
    }
}

#[test]
fn unreadable_arguments_give_no_key_or_branch() {
    let long = "a".repeat(201);
    let bad_repos = [
        json!({"org": "a/b", "name": "r", "from": "f"}),
        json!({"org": "", "name": "r", "from": "f"}),
        json!({"org": "o", "name": long, "from": "f"}),
        json!({"org": "o\u{7}", "name": "r", "from": "f"}),
        json!({"org": "o", "name": "r x", "from": "f"}),
        json!({"org": 7, "name": "r", "from": "f"}),
        json!({"name": "r", "from": "f"}),
    ];
    for args in bad_repos {
        let call = dev_call(&info("open_pr"), &args);
        assert_eq!(call.repo_key, None, "{args}");
        assert_eq!(call.branch.as_deref(), Some("f"), "{args}");
    }
    let bad_branches = [
        json!({"org": "o", "name": "r", "from": "user:f"}),
        json!({"org": "o", "name": "r"}),
        json!({"org": "o", "name": "r", "from": ""}),
        json!({"org": "o", "name": "r", "from": "f\n"}),
        json!({"org": "o", "name": "r", "from": "a".repeat(201)}),
    ];
    for args in bad_branches {
        let call = dev_call(&info("open_pr"), &args);
        assert_eq!(call.branch, None, "{args}");
        assert_eq!(
            call.repo_key.as_deref(),
            Some("code.example.org/o/r"),
            "{args}"
        );
    }
}

#[test]
fn good_arguments_give_the_key_and_branch_and_a_merge_has_no_branch() {
    let args = json!({"org": "Team", "name": "App.git", "from": "feature/x", "n": 4});
    let call = dev_call(&info("open_pr"), &args);
    assert_eq!(
        call,
        open(Some("code.example.org/Team/App"), Some("feature/x"))
    );
    let merge = dev_call(&info("merge_pr"), &args);
    assert_eq!(merge.role, PrRole::MergePr);
    assert_eq!(merge.branch, None);
    assert_eq!(merge.repo_key.as_deref(), Some("code.example.org/Team/App"));
}

#[test]
fn a_tool_without_a_known_role_has_no_dev_info() {
    assert_eq!(DevInfo::new("", HashMap::new(), HOST.into(), false), None);
    assert_eq!(
        DevInfo::new("push", HashMap::new(), HOST.into(), false),
        None
    );
}
