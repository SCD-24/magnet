//! Tests of the memory tool: the exact-ref rule, the judge skip of `memory@1:search` on
//! `internal:memory`, and the outside-content rule over `sources`, checked against the cases the
//! memory engine and the agent worker share.

use serde_json::{json, Value};

use super::memory::{is_worker_executed, search_brings_outside_content, MEMORY_SEARCH_REF};
use super::*;

/// The shared cases of the outside-content rule: each has `name`, `outside` and, unless the case
/// is the missing key, `sources`.
const VECTORS: &str =
    include_str!("../../../../packages/api-contract/src/retrieval-taint.vectors.json");

const MEMORY_DEST: &str = "internal:memory";

/// A read-risk search; `destination`, `host` and `domains` default to the seeded tool's pairing.
struct MemoryCase {
    tool_ref: &'static str,
    destination: &'static str,
    host: Option<&'static str>,
    domains: Vec<String>,
    taint: Vec<String>,
    risk: RiskClass,
}

impl MemoryCase {
    fn new(tool_ref: &'static str) -> Self {
        Self {
            tool_ref,
            destination: MEMORY_DEST,
            host: None,
            domains: vec![MEMORY_DEST.to_string()],
            taint: vec![],
            risk: RiskClass::Read,
        }
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        let args = json!({"query": "q", "sources": ["history"]});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: Value::Null,
            actions: Some(crate::eval::every_test_actions()),
        };
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: self.destination,
            host: self.host,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

#[test]
fn only_the_exact_search_ref_is_worker_executed() {
    assert!(is_worker_executed(MEMORY_SEARCH_REF));
    assert!(super::is_worker_executed("memory@1:search"));
    assert!(!is_runtime_executed("memory@1:search"));
    for tool_ref in [
        "memory@2:search",
        "memory@1:write",
        "memory@1:search2",
        "memory@",
        "memory",
    ] {
        assert!(!is_worker_executed(tool_ref), "{tool_ref}");
        assert!(!super::is_worker_executed(tool_ref), "{tool_ref}");
    }
}

#[test]
fn every_shared_vector_gives_the_outside_value_it_states() {
    let cases: Vec<Value> = serde_json::from_str(VECTORS).unwrap();
    assert_ne!(cases.len(), 0);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let outside = case["outside"].as_bool().unwrap();
        let mut arguments = json!({"query": "q"});
        if let Some(sources) = case.get("sources") {
            arguments["sources"] = sources.clone();
        }
        assert_eq!(search_brings_outside_content(&arguments), outside, "{name}");
        let labelled = !labels_to_write(
            MEMORY_SEARCH_REF,
            RiskClass::Read,
            &arguments,
            GateMode::Enforce,
        )
        .is_empty();
        assert_eq!(labelled, outside, "{name}: label");
    }
}

#[test]
fn arguments_that_are_not_an_object_are_outside_content() {
    for arguments in [Value::Null, json!([]), json!("memory")] {
        assert!(search_brings_outside_content(&arguments), "{arguments}");
    }
}

#[test]
fn the_seeded_search_skips_the_judge_and_a_tainted_one_does_not_ask() {
    let mut c = MemoryCase::new("memory@1:search");
    c.taint = vec!["web".to_string()];
    for judge in [
        JudgeResult::Allow,
        JudgeResult::Ask,
        JudgeResult::Unavailable,
        JudgeResult::Block,
    ] {
        let d = c.eval(judge);
        assert_eq!(
            verdict(&d),
            (Outcome::Allow, STAGE_GRANT, "memory_search"),
            "{judge:?}"
        );
    }
}

#[test]
fn a_search_that_is_not_a_read_goes_to_the_judge() {
    let mut c = MemoryCase::new("memory@1:search");
    c.risk = RiskClass::WriteReversible;
    let d = c.eval(JudgeResult::Block);
    assert_eq!(verdict(&d), (Outcome::Block, STAGE_JUDGE, "judge_block"));
}

#[test]
fn another_destination_domain_list_or_memory_ref_never_skips_the_judge() {
    let invalid = (Outcome::Block, STAGE_HARD, "destination_invalid");
    let mut other_destination = MemoryCase::new("memory@1:search");
    other_destination.destination = "internal:skills";
    assert_eq!(
        verdict(&other_destination.eval(JudgeResult::Allow)),
        invalid
    );
    for domains in [
        vec![],
        vec!["internal:skills".to_string()],
        vec![MEMORY_DEST.to_string(), "api.example.com".to_string()],
    ] {
        let mut c = MemoryCase::new("memory@1:search");
        c.domains.clone_from(&domains);
        assert_eq!(verdict(&c.eval(JudgeResult::Allow)), invalid, "{domains:?}");
    }
    for tool_ref in ["memory@2:search", "memory@1:write"] {
        let c = MemoryCase::new(tool_ref);
        assert_eq!(verdict(&c.eval(JudgeResult::Allow)), invalid, "{tool_ref}");
    }
    let mut outside = MemoryCase::new("memory@1:search");
    outside.destination = "https://api.example.com/x";
    outside.host = Some("api.example.com");
    outside.domains = vec!["api.example.com".to_string()];
    let d = outside.eval(JudgeResult::Block);
    assert_eq!(verdict(&d), (Outcome::Block, STAGE_JUDGE, "judge_block"));
}
