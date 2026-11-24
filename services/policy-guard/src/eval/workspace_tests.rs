//! Tests of the working-folder rule: what a confined sub-agent may call, where, and what it may
//! spawn; and the one rule of a spawn's `repo`.

use serde_json::{json, Value};

use super::{inside, spawn_repo_ok, workspace_check, Confined, WORKSPACE_REFS};
use crate::eval::{Decision, STAGE_HARD};

/// The working folder of the confined sub-agent.
const F: &str = "~/.sub-agents/01HZX0000000000000000000AA";
/// The tool ref of a spawn.
const SPAWN: &str = "magnet.spawn_subagent";
/// The refs whose `path` is checked.
const PATH_REFS: [&str; 3] = ["files@1:write", "files@1:edit", "files@1:delete"];
/// The refs whose `cwd` is checked.
const CWD_REFS: [&str; 2] = ["computer@1:exec", "computer@1:run_job"];

/// Every action of the catalogue's `files` and `computer` tools that is not in
/// [`WORKSPACE_REFS`] (the `riskClasses` of `packages/api-contract/src/first-party-tools.ts`:
/// `files` has no such action, `computer` has these thirteen).
const REFUSED_COMPUTER_ACTIONS: [&str; 13] = [
    "start_program",
    "exec_root",
    "install_packages",
    "type",
    "key",
    "click",
    "set_value",
    "move",
    "scroll",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "cancel_wake",
];

/// A BLOCK at stage `hard_rules` with `reason`.
fn refused(reason: &str) -> Decision {
    Decision::block(STAGE_HARD, reason)
}

/// The verdict for a tool call of a sub-agent confined to [`F`].
fn call(tool_ref: &str, args: &Value) -> Option<Decision> {
    let confined = Confined { folder: Some(F) };
    workspace_check(Some(confined), false, tool_ref, args)
}

/// The verdict for a tool call of a confined sub-agent whose folder is not recorded.
fn call_without_folder(tool_ref: &str, args: &Value) -> Option<Decision> {
    let confined = Confined { folder: None };
    workspace_check(Some(confined), false, tool_ref, args)
}

/// The verdict for a spawn of a sub-agent confined to [`F`].
fn spawn(args: &Value) -> Option<Decision> {
    let confined = Confined { folder: Some(F) };
    workspace_check(Some(confined), true, SPAWN, args)
}

/// Arguments naming `value` as both `path` and `cwd`.
fn at(value: &str) -> Value {
    json!({"path": value, "cwd": value, "command": "ls"})
}

#[test]
fn a_caller_that_is_not_confined_is_never_refused() {
    let outside = at("~/proj/a.txt");
    for tool_ref in WORKSPACE_REFS.iter().chain(&["computer@1:start_program"]) {
        let got = workspace_check(None, false, tool_ref, &outside);
        assert_eq!(got, None, "{tool_ref}");
    }
    assert_eq!(workspace_check(None, true, SPAWN, &json!({})), None);
}

#[test]
fn each_workspace_ref_passes_with_a_path_or_cwd_inside() {
    assert_eq!(WORKSPACE_REFS.len(), 16);
    let inside = at(&format!("{F}/src/a.txt"));
    for tool_ref in WORKSPACE_REFS {
        assert_eq!(call(tool_ref, &inside), None, "{tool_ref}");
    }
}

#[test]
fn every_other_files_or_computer_action_is_refused() {
    let inside = at(&format!("{F}/a.txt"));
    for action in REFUSED_COMPUTER_ACTIONS {
        let tool_ref = format!("computer@1:{action}");
        let got = call(&tool_ref, &inside);
        assert_eq!(got, Some(refused("workspace_refused")), "{tool_ref}");
    }
    for tool_ref in ["computer@1:zzz", "files@1:move", "computer@2:exec"] {
        let got = call(tool_ref, &inside);
        assert_eq!(got, Some(refused("workspace_refused")), "{tool_ref}");
        let got = call_without_folder(tool_ref, &inside);
        assert_eq!(got, Some(refused("workspace_refused")), "{tool_ref}");
    }
}

#[test]
fn the_refused_list_and_the_allowlist_are_the_whole_catalogue() {
    // 8 files actions and 21 computer actions (first-party-tools.ts).
    let listed = |tool: &str| {
        WORKSPACE_REFS
            .iter()
            .filter(|r| r.starts_with(tool))
            .count()
    };
    assert_eq!(listed("files@1:"), 8);
    assert_eq!(listed("computer@1:") + REFUSED_COMPUTER_ACTIONS.len(), 21);
    for action in REFUSED_COMPUTER_ACTIONS {
        let tool_ref = format!("computer@1:{action}");
        assert!(!WORKSPACE_REFS.contains(&tool_ref.as_str()), "{tool_ref}");
    }
}

#[test]
fn other_tools_are_not_this_rules_business() {
    let outside = at("~/proj");
    for tool_ref in ["skills@1:read", "plan@1:show", "web_fetch@1:fetch"] {
        assert_eq!(call(tool_ref, &outside), None, "{tool_ref}");
        assert_eq!(call_without_folder(tool_ref, &outside), None, "{tool_ref}");
    }
}

#[test]
fn without_a_recorded_folder_nothing_is_inside() {
    let args = at(&format!("{F}/a.txt"));
    for tool_ref in PATH_REFS {
        let got = call_without_folder(tool_ref, &args);
        assert_eq!(got, Some(refused("workspace_outside")), "{tool_ref}");
    }
    for tool_ref in CWD_REFS {
        for args in [&args, &at(F), &at("~/proj"), &json!({"command": "ls"})] {
            let got = call_without_folder(tool_ref, args);
            assert_eq!(
                got,
                Some(refused("workspace_cwd_required")),
                "{tool_ref} {args}"
            );
        }
    }
    for tool_ref in ["files@1:read", "files@1:grep", "files@1:list"] {
        assert_eq!(call_without_folder(tool_ref, &args), None, "{tool_ref}");
    }
    let confined = Confined { folder: Some("") };
    for value in ["/etc", "", "~/proj"] {
        let got = workspace_check(Some(confined), false, "computer@1:exec", &at(value));
        assert_eq!(got, Some(refused("workspace_cwd_required")), "{value}");
    }
}

#[test]
fn a_spawn_must_give_the_child_a_folder_of_its_own() {
    for args in [
        json!({"isolation": "none"}),
        json!({"isolation": "none", "repo": "~/proj"}),
        json!({}),
        json!({"isolation": null}),
        json!({"isolation": 1}),
        json!({"isolation": 1, "repo": "~/proj"}),
        json!({"isolation": true, "repo": "~/proj"}),
        json!({"isolation": null, "repo": null}),
        json!({"isolation": null, "repo": 1}),
        json!({"isolation": "Workspace"}),
    ] {
        let got = spawn(&args);
        assert_eq!(got, Some(refused("workspace_spawn_shared")), "{args}");
    }
    for args in [
        json!({"repo": "~/proj"}),
        json!({"isolation": null, "repo": "~/proj"}),
        json!({"isolation": "workspace"}),
        json!({"isolation": "workspace", "repo": "~/proj"}),
    ] {
        assert_eq!(spawn(&args), None, "{args}");
    }
}

#[test]
fn each_checked_ref_is_held_to_the_folder() {
    let inside = at(&format!("{F}/a.txt"));
    let outside = at("~/proj/a.txt");
    for tool_ref in PATH_REFS {
        assert_eq!(call(tool_ref, &inside), None, "{tool_ref}");
        let got = call(tool_ref, &outside);
        assert_eq!(got, Some(refused("workspace_outside")), "{tool_ref}");
    }
    for tool_ref in CWD_REFS {
        assert_eq!(call(tool_ref, &inside), None, "{tool_ref}");
        let got = call(tool_ref, &outside);
        assert_eq!(got, Some(refused("workspace_cwd_required")), "{tool_ref}");
    }
}

#[test]
fn inside_is_the_folder_itself_or_a_clean_path_below_it() {
    let folder = Some(F);
    for value in [F.to_string(), format!("{F}/a"), format!("{F}/a/b.c/./d")] {
        assert!(inside(folder, &value), "{value}");
    }
    for value in [
        format!("{F}/../x"),
        format!("{F}/a/../../x"),
        format!("{F}/.."),
        format!("{F}//x"),
        format!("{F}/"),
        format!("{F}x"),
        format!("{F}\\x"),
        format!("{F}/a\\..\\b"),
        format!("{F}/a\nb"),
        format!("{F}/a\u{0}"),
        format!("/home/agent/{}", &F[2..]),
        "~/other".to_string(),
        "~/.sub-agents".to_string(),
        "~/".to_string(),
        String::new(),
    ] {
        assert!(!inside(folder, &value), "{value:?}");
        assert!(!inside(None, &value), "{value:?}");
    }
    assert!(!inside(None, F));
    assert!(!inside(Some(""), "/etc"));
    assert!(!inside(Some(""), ""));
}

#[test]
fn a_home_write_outside_the_folder_is_refused_and_a_shared_file_passes() {
    for path in [
        format!("{F}/../x"),
        format!("{F}//x"),
        format!("{F}x"),
        "~/other".to_string(),
    ] {
        let got = call("files@1:write", &json!({"path": path}));
        assert_eq!(got, Some(refused("workspace_outside")), "{path}");
    }
    assert_eq!(call("files@1:write", &json!({"path": F})), None);
    for path in ["notes/a.txt", "/report.pdf", "/home/agent/proj/a.txt"] {
        for tool_ref in PATH_REFS {
            let args = json!({"path": path});
            assert_eq!(call(tool_ref, &args), None, "{tool_ref} {path}");
            assert_eq!(call_without_folder(tool_ref, &args), None, "{path}");
        }
    }
}

#[test]
fn a_read_outside_the_folder_passes() {
    for tool_ref in ["files@1:read", "files@1:grep"] {
        let got = call(tool_ref, &json!({"path": "~/proj/a.txt"}));
        assert_eq!(got, None, "{tool_ref}");
    }
}

#[test]
fn an_exec_needs_a_cwd_inside_the_folder() {
    for args in [
        json!({"command": "ls"}),
        json!({"command": "ls", "cwd": null}),
        json!({"command": "ls", "cwd": 1}),
        json!({"command": "ls", "cwd": "~/"}),
        json!({"command": "ls", "cwd": "~/proj"}),
        json!({"command": "ls", "cwd": format!("/home/agent/{}", &F[2..])}),
        json!({"command": "ls", "cwd": format!("{F}/../..")}),
    ] {
        for tool_ref in CWD_REFS {
            let got = call(tool_ref, &args);
            assert_eq!(
                got,
                Some(refused("workspace_cwd_required")),
                "{tool_ref} {args}"
            );
        }
    }
    assert_eq!(call("computer@1:exec", &json!({"cwd": F})), None);
}

/// The shared cases of the one repo rule: each has `repo`, `ok` and `why`.
const SPAWN_REPO_VECTORS: &str =
    include_str!("../../../../packages/runtime-contracts/src/spawn-repo.vectors.json");

#[test]
fn a_spawn_repo_follows_every_shared_vector() {
    let cases: Vec<Value> = serde_json::from_str(SPAWN_REPO_VECTORS).unwrap();
    assert_ne!(cases.len(), 0);
    for case in cases {
        let ok = case["ok"].as_bool().unwrap();
        assert_eq!(spawn_repo_ok(&json!({"repo": case["repo"]})), ok, "{case}");
    }
}

#[test]
fn a_spawn_repo_follows_the_one_repo_rule() {
    let longest = format!("~/{}", "a".repeat(1022));
    for args in [
        json!({}),
        json!({"isolation": null}),
        json!({"repo": "~/proj"}),
        json!({"repo": "~/a/b.c/d-e_f"}),
        json!({"repo": "~/.config"}),
        json!({"repo": "~/Büro"}),
        json!({"repo": longest}),
    ] {
        assert!(spawn_repo_ok(&args), "{args}");
    }
    let too_long = format!("~/{}", "a".repeat(1023));
    for repo in [
        json!(null),
        json!(1),
        json!(["~/proj"]),
        json!(""),
        json!("~"),
        json!("~/"),
        json!("/etc"),
        json!("proj"),
        json!("~proj"),
        json!("~//proj"),
        json!("~/a//b"),
        json!("~/proj/"),
        json!("~/."),
        json!("~/a/./b"),
        json!("~/.."),
        json!("~/a/../b"),
        json!("~/a\\b"),
        json!("~/a b"),
        json!("~/a\tb"),
        json!("~/a\nb"),
        json!("~/a\u{a0}b"),
        json!("~/a\u{feff}b"),
        json!("~/a\u{0}b"),
        json!("~/a\u{7f}b"),
        json!("~/a:b"),
        json!("~/a,b"),
        json!(too_long),
    ] {
        assert!(!spawn_repo_ok(&json!({"repo": repo})), "{repo}");
    }
}

/// #804: a confined sub-agent's call whose ref does not parse could name `files` or `computer`
/// as far as any reader can tell, so it is refused.
#[test]
fn a_confined_call_with_an_unparsable_ref_is_refused() {
    for bad in [
        "",
        "files",
        "files@0:read",
        "files@1:",
        "files@1:read:x",
        "@1:read",
    ] {
        assert_eq!(
            call(bad, &json!({})),
            Some(refused("workspace_refused")),
            "{bad:?}"
        );
    }
}
