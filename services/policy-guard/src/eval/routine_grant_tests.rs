use serde_json::{json, Value};

use super::routine_grant::{
    command_action, refusal, spec_hash, Action, CommandAction, REASON_ACTION_NOT_COVERED,
    REASON_COMMAND_NOT_GRANTED, REASON_MISSING, REASON_REVOKED, REASON_UNREADABLE,
};
use crate::store::{RoutineGrantFacts, StoredGrant};

const VECTORS: &str = include_str!("../../testdata/routine-grant-vectors.json");
type Break = Box<dyn Fn(&mut StoredGrant)>;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn vectors() -> Value {
    serde_json::from_str(VECTORS).expect("vectors are JSON")
}

fn routine_hash(r: &Value) -> String {
    let filter = (!r["event_filter"].is_null()).then_some(&r["event_filter"]);
    spec_hash(
        r["agent_id"].as_str().unwrap(),
        r["kind"].as_str().unwrap(),
        filter,
        r["prompt"].as_str().unwrap(),
    )
}

fn facts_of(case: &Value) -> RoutineGrantFacts {
    let (r, g) = (&case["routine"], &case["grant"]);
    let hash = g["spec_hash"]
        .as_str()
        .map_or_else(|| routine_hash(r), str::to_string);
    RoutineGrantFacts {
        agent_id: r["agent_id"].as_str().unwrap().into(),
        kind: r["kind"].as_str().unwrap().into(),
        event_filter: (!r["event_filter"].is_null()).then(|| r["event_filter"].clone()),
        prompt: r["prompt"].as_str().unwrap().into(),
        now_s: case["now"].as_i64().unwrap(),
        grant: Some(StoredGrant {
            spec_hash: hash,
            created_at: g["created_at"].as_i64().unwrap(),
            expires_at: g["expires_at"].as_i64().unwrap(),
            commands: g["commands"].clone(),
            hosts: g["hosts"].clone(),
            limits: g["limits"].clone(),
            revoked_at: None,
        }),
    }
}

#[test]
fn the_spec_hash_matches_the_vectors_the_typescript_side_pins() {
    for v in vectors()["spec_hash_vectors"].as_array().unwrap() {
        assert_eq!(routine_hash(&v["routine"]), v["hash"].as_str().unwrap());
    }
}

#[test]
fn every_vector_case_gets_the_answer_routine_grant_covers_gives() {
    let doc = vectors();
    let cases = doc["cases"].as_array().unwrap();
    assert!(cases.len() >= 30);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let tool_ref = format!("computer@1:{}", case["action"].as_str().unwrap());
        let action = command_action(&tool_ref).expect(name);
        let got = refusal(Some(&facts_of(case)), AGENT, action, &case["arguments"]);
        assert_eq!(got, case["expected"].as_str(), "{name}");
    }
}

fn covered_case() -> Value {
    vectors()["cases"][0].clone()
}

fn start_args() -> Value {
    covered_case()["arguments"].clone()
}

fn start() -> CommandAction {
    CommandAction::Grantable(Action::StartProgram)
}

#[test]
fn only_the_command_running_computer_actions_are_judged() {
    for (tool_ref, want) in [
        ("computer@1:start_program", Some(start())),
        ("computer@2:start_program", Some(start())),
        (
            "computer@1:exec",
            Some(CommandAction::Grantable(Action::Exec)),
        ),
        (
            "computer@1:run_job",
            Some(CommandAction::Grantable(Action::RunJob)),
        ),
        ("computer@1:exec_root", Some(CommandAction::Never)),
        ("computer@1:screenshot", None),
        ("computer@1:stop_program", None),
        ("files@1:write", None),
        ("rooms@1:post", None),
        ("start_program", None),
        ("computer@1:exec_root@x", None),
        ("", None),
    ] {
        assert_eq!(command_action(tool_ref), want, "{tool_ref}");
    }
}

#[test]
fn a_routine_with_no_row_or_no_grant_is_missing() {
    let case = covered_case();
    assert_eq!(
        refusal(None, AGENT, start(), &start_args()),
        Some(REASON_MISSING)
    );
    let mut facts = facts_of(&case);
    facts.grant = None;
    assert_eq!(
        refusal(Some(&facts), AGENT, start(), &start_args()),
        Some(REASON_MISSING)
    );
}

#[test]
fn a_revoked_grant_is_refused_even_when_it_would_cover_the_call() {
    let mut facts = facts_of(&covered_case());
    assert_eq!(refusal(Some(&facts), AGENT, start(), &start_args()), None);
    facts.grant.as_mut().unwrap().revoked_at = Some(1500);
    assert_eq!(
        refusal(Some(&facts), AGENT, start(), &start_args()),
        Some(REASON_REVOKED)
    );
}

#[test]
fn another_agents_task_has_no_grant_on_the_routine() {
    let facts = facts_of(&covered_case());
    let other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    assert_eq!(
        refusal(Some(&facts), other, start(), &start_args()),
        Some(REASON_MISSING)
    );
}

#[test]
fn a_stored_grant_that_does_not_parse_is_unreadable_and_never_covers() {
    let base = facts_of(&covered_case());
    let mut broken: Vec<(&str, Break)> = vec![
        (
            "commands not an array",
            Box::new(|g| g.commands = json!({})),
        ),
        ("no commands", Box::new(|g| g.commands = json!([]))),
        (
            "unknown field on an entry",
            Box::new(|g| g.commands[0]["extra"] = json!(1)),
        ),
        (
            "unknown action",
            Box::new(|g| g.commands[0]["action"] = json!("exec_root")),
        ),
        (
            "desktop mode",
            Box::new(|g| g.commands[0]["mode"] = json!("desktop")),
        ),
        (
            "an exec entry with a display",
            Box::new(|g| {
                g.commands = json!([{"action":"exec","command":"ls","mode":"display","ports":[]}]);
            }),
        ),
        (
            "a start entry with a cwd",
            Box::new(|g| g.commands[0]["cwd"] = json!("~/x")),
        ),
        (
            "a start entry with a secret",
            Box::new(|g| g.commands[0]["with_secret"] = json!("magnet-gh-pat")),
        ),
        (
            "a run_job entry with a secret",
            Box::new(|g| {
                g.commands = json!([{"action":"run_job","command":"ls","mode":"none","ports":[],
                    "with_secret":"magnet-gh-pat"}]);
            }),
        ),
        (
            "an exec entry with a secret that is not a name",
            Box::new(|g| {
                g.commands = json!([{"action":"exec","command":"ls","mode":"none","ports":[],
                    "with_secret":"Not A Name"}]);
            }),
        ),
        (
            "an exec entry with an empty secret",
            Box::new(|g| {
                g.commands = json!([{"action":"exec","command":"ls","mode":"none","ports":[],
                    "with_secret":""}]);
            }),
        ),
        (
            "an exec entry with a secret that is not a string",
            Box::new(|g| {
                g.commands = json!([{"action":"exec","command":"ls","mode":"none","ports":[],
                    "with_secret":7}]);
            }),
        ),
        (
            "limits missing a cap",
            Box::new(|g| g.limits = json!({"wall_clock_s": 60})),
        ),
        (
            "a zero wall clock",
            Box::new(|g| g.limits["wall_clock_s"] = json!(0)),
        ),
        (
            "hosts not an array",
            Box::new(|g| g.hosts = json!("example.com")),
        ),
        (
            "spec hash not hex",
            Box::new(|g| g.spec_hash = "ABC".into()),
        ),
        (
            "a grant that outlives 30 days",
            Box::new(|g| g.expires_at = g.created_at + 2_592_001),
        ),
        (
            "a grant that ends before it starts",
            Box::new(|g| g.expires_at = g.created_at),
        ),
    ];
    for (name, change) in &mut broken {
        let mut facts = base.clone();
        change(facts.grant.as_mut().unwrap());
        assert_eq!(
            refusal(Some(&facts), AGENT, start(), &start_args()),
            Some(REASON_UNREADABLE),
            "{name}"
        );
    }
}

#[test]
fn an_argument_the_grant_does_not_know_refuses_the_call() {
    let facts = facts_of(&covered_case());
    for (name, args) in [
        (
            "an unknown key",
            json!({"name":"b","command":"open-browser","display":true,"env":"X=1"}),
        ),
        (
            "a cwd on start_program",
            json!({"name":"b","command":"open-browser","display":true,"cwd":"~/x"}),
        ),
        (
            "a string display",
            json!({"name":"b","command":"open-browser","display":"true"}),
        ),
        (
            "a numeric command",
            json!({"name":"b","command":7,"display":true}),
        ),
        (
            "a with_secret on start_program",
            json!({"name":"b","command":"open-browser","display":true,"with_secret":"magnet-gh-pat"}),
        ),
        ("no command", json!({"name":"b","display":true})),
        ("a non-object", json!(["open-browser"])),
        ("null", Value::Null),
    ] {
        assert_eq!(
            refusal(Some(&facts), AGENT, start(), &args),
            Some(REASON_COMMAND_NOT_GRANTED),
            "{name}"
        );
    }
}

#[test]
fn exec_root_is_never_granted_whatever_the_grant_holds() {
    let mut facts = facts_of(&covered_case());
    facts.grant.as_mut().unwrap().commands =
        json!([{"action":"exec","command":"id","mode":"none","ports":[]}]);
    assert_eq!(
        refusal(
            Some(&facts),
            AGENT,
            CommandAction::Never,
            &json!({"command": "id"})
        ),
        Some(REASON_ACTION_NOT_COVERED)
    );
}

#[test]
fn the_stage_gives_only_reasons_the_workers_hints_know() {
    let all = super::routine_grant::reasons();
    assert_eq!(all.len(), 10);
    assert!(all.iter().all(|r| r.starts_with("grant_")));
}

#[test]
fn an_exec_entry_may_name_a_secret_and_an_old_entry_without_one_still_parses() {
    let mut facts = facts_of(&covered_case());
    facts.grant.as_mut().unwrap().commands = json!([
        {"action":"exec","command":"git push","mode":"none","ports":[],"with_secret":"magnet-gh-pat"},
        {"action":"exec","command":"ls","mode":"none","ports":[]}
    ]);
    let exec = command_action("computer@1:exec").unwrap();
    let call = |args: Value| refusal(Some(&facts), AGENT, exec, &args);
    assert_eq!(
        call(json!({"command":"git push","timeout_s":60,"with_secret":"magnet-gh-pat"})),
        None
    );
    assert_eq!(call(json!({"command":"ls","timeout_s":60})), None);
    for args in [
        json!({"command":"git push","timeout_s":60}),
        json!({"command":"git push","timeout_s":60,"with_secret":"other"}),
        json!({"command":"ls","timeout_s":60,"with_secret":"magnet-gh-pat"}),
        json!({"command":"git push","timeout_s":60,"with_secret":["magnet-gh-pat"]}),
    ] {
        assert_eq!(
            call(args.clone()),
            Some(REASON_COMMAND_NOT_GRANTED),
            "{args}"
        );
    }
}
