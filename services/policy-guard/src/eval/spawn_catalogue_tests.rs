//! Spawn catalogue classification tests.

use super::*;

/// Every first-party action and whether a sub-agent may be granted it. A new catalogue action
/// fails `the_catalogue_is_fully_classified` until it is listed here.
const CLASSIFIED: &[(&str, &str, bool)] = &[
    ("web_fetch", "fetch", true),
    ("web_search", "search", true),
    ("files", "read", true),
    ("files", "view", true),
    ("files", "write", true),
    ("files", "list", true),
    ("files", "delete", true),
    ("files", "grep", true),
    ("files", "glob", true),
    ("files", "edit", true),
    ("computer", "move", true),
    ("computer", "click", true),
    ("computer", "type", true),
    ("computer", "key", true),
    ("computer", "scroll", true),
    ("computer", "exec", true),
    ("computer", "exec_root", false),
    ("computer", "wait_for", true),
    ("computer", "set_value", true),
    ("computer", "ui_tree", true),
    ("computer", "screenshot", true),
    ("computer", "install_packages", false),
    ("computer", "start_program", true),
    ("computer", "list_programs", true),
    ("computer", "program_logs", true),
    ("computer", "stop_program", true),
    ("computer", "keep_program_awake", true),
    ("computer", "wake_when", true),
    ("computer", "list_wakes", true),
    ("computer", "cancel_wake", true),
    ("computer", "read_page", true),
    ("routines", "list", false),
    ("routines", "create", false),
    ("routines", "update", false),
    ("routines", "pause", false),
    ("routines", "resume", false),
    ("routines", "delete", false),
    ("skills", "read", true),
    ("skills", "propose", false),
    ("secrets", "request", false),
    ("secrets", "list", false),
    ("secrets", "send", false),
    ("rooms", "list", true),
    ("rooms", "read", true),
    ("rooms", "post", false),
    ("memory", "search", true),
    ("resolve_link", "resolve", true),
    ("linkedin_jobs", "search", true),
    ("linkedin_jobs", "read", true),
    ("ask_user", "ask", false),
    ("work_item", "create", false),
    ("work_item", "show", false),
    ("work_item", "list", false),
    ("work_item", "fact", false),
    ("work_item", "state", false),
    ("work_item", "handoff", false),
    ("work_item", "update", false),
];

/// `(tool, action)` pairs of `OPT_IN_AGENT_TOOLS` and `DEFAULT_AGENT_TOOLS` in the TypeScript
/// catalogue.
fn catalogue() -> Vec<(String, String)> {
    let src = include_str!("../../../../packages/api-contract/src/first-party-tools.ts");
    // The opt-in list is declared first, so the block up to the seeded rows holds both lists.
    let start = src.find("export const OPT_IN_AGENT_TOOLS").unwrap();
    let block = &src[start..start + src[start..].find("/** One seeded").unwrap()];
    let mut out = Vec::new();
    for seg in block.split("tool_id: '").skip(1) {
        let tool = seg.split('\'').next().unwrap();
        let acts = seg
            .split("actions: [")
            .nth(1)
            .unwrap()
            .split(']')
            .next()
            .unwrap();
        for a in acts.split('\'').skip(1).step_by(2) {
            out.push((tool.to_string(), a.to_string()));
        }
    }
    out
}

#[test]
fn the_catalogue_is_fully_classified() {
    let cat = catalogue();
    assert!(cat.len() >= 30, "catalogue parse found {}", cat.len());
    for (tool, action) in &cat {
        assert!(
            CLASSIFIED.iter().any(|(t, a, _)| t == tool && a == action),
            "{tool}:{action} is neither grantable nor never-grantable in CLASSIFIED"
        );
    }
    for (tool, action, grantable) in CLASSIFIED {
        // Every classified action, `skills:propose` included, is in the default or opt-in list.
        assert!(
            cat.iter().any(|(t, a)| t == tool && a == action),
            "{tool}:{action} is not in the catalogue"
        );
        assert_eq!(never_grantable(tool, action), !grantable, "{tool}:{action}");
    }
}
