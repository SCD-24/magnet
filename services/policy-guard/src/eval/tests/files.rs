use super::*;

const FILES_DELETE: &str = "files@1:delete";

fn files_delete_rule() -> Rule {
    Rule {
        scope: Scope::Agent,
        scope_ref: Some("AGENT".to_string()),
        conditions: json!({"tool_ref": "files@*:delete"}),
        mode: RuleMode::Ask,
        always_ask: true,
        expired: false,
    }
}

/// A files action on `internal:files` with an allow grant.
struct FilesCase {
    tool_ref: &'static str,
    risk: RiskClass,
    path: &'static str,
    taint: Vec<String>,
    mode: AgentMode,
    rules: Vec<Rule>,
    approved: bool,
    unattended: bool,
    grant_mode: GrantMode,
}

impl FilesCase {
    fn new(tool_ref: &'static str, risk: RiskClass) -> Self {
        Self {
            tool_ref,
            risk,
            path: "a.txt",
            taint: vec![],
            mode: AgentMode::Normal,
            rules: vec![],
            approved: false,
            unattended: false,
            grant_mode: GrantMode::Allow,
        }
    }

    fn delete() -> Self {
        Self::new(FILES_DELETE, RiskClass::WriteIrreversible)
    }

    fn with_default_rule(mut self) -> Self {
        self.rules.push(files_delete_rule());
        self
    }

    fn tainted(mut self) -> Self {
        self.taint = vec!["web".to_string()];
        self
    }

    fn at(mut self, path: &'static str) -> Self {
        self.path = path;
        self
    }

    fn eval(&self) -> Decision {
        self.eval_judged(JudgeResult::Allow)
    }

    fn eval_judged(&self, judge: JudgeResult) -> Decision {
        let args = json!({"path": self.path});
        let domains = vec!["internal:files".to_string()];
        let g = grant(self.grant_mode);
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: "internal:files",
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: self.mode,
            risk: self.risk,
            allowed_domains: &domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &self.rules,
            approved: self.approved,
            control_held_by_user: false,
            unattended: self.unattended,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

const NON_ALLOW_JUDGE_RESULTS: [JudgeResult; 3] = [
    JudgeResult::Ask,
    JudgeResult::Unavailable,
    JudgeResult::Block,
];

#[test]
fn files_reads_skip_the_judge() {
    for tool in ["files@1:read", "files@1:view", "files@1:list"] {
        for judge in NON_ALLOW_JUDGE_RESULTS {
            let d = FilesCase::new(tool, RiskClass::Read).eval_judged(judge);
            assert_eq!(stage_of(&d), (Outcome::Allow, "grant"), "{tool} {judge:?}");
            assert_eq!(d.reason, "files_read", "{tool} {judge:?}");
        }
    }
}

#[test]
fn a_tainted_turn_can_still_view_an_attachment() {
    let d = FilesCase::new("files@1:view", RiskClass::Read)
        .tainted()
        .eval_judged(JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
    assert_eq!(d.reason, "files_read");
}

#[test]
fn grep_and_glob_under_the_shared_root_are_taint_handled_like_read() {
    for tool in ["files@1:read", "files@1:grep", "files@1:glob"] {
        let d = FilesCase::new(tool, RiskClass::Read)
            .at("/shared/a")
            .tainted()
            .eval_judged(JudgeResult::Ask);
        assert_eq!(stage_of(&d), (Outcome::Allow, "grant"), "{tool}");
        assert_eq!(d.reason, "files_read", "{tool}");
    }
}

#[test]
fn reversible_files_edit_is_taint_exempt() {
    let d = FilesCase::new("files@1:edit", RiskClass::WriteReversible)
        .tainted()
        .eval();
    assert_eq!(d.outcome, Outcome::Allow, "{}", d.reason);
}

#[test]
fn a_deny_or_ask_rule_beats_the_files_read_allowance() {
    let mut c = FilesCase::new("files@1:read", RiskClass::Read);
    c.rules.push(rule(RuleMode::Deny, Scope::User, None));
    let d = c.eval_judged(JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Block, "user_rules"));

    let mut c = FilesCase::new("files@1:read", RiskClass::Read);
    c.rules.push(rule(RuleMode::Ask, Scope::User, None));
    let d = c.eval_judged(JudgeResult::Ask);
    assert_eq!(d.outcome, Outcome::Ask);
    assert_ne!(d.reason, "files_read");
}

#[test]
fn an_approve_grant_still_gates_a_files_read() {
    let mut c = FilesCase::new("files@1:read", RiskClass::Read);
    c.grant_mode = GrantMode::Approve;
    let d = c.eval_judged(JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Ask, "hard_rules"));
    assert_eq!(d.reason, "grant_requires_approval");
}

#[test]
fn files_write_is_still_judged() {
    let c = FilesCase::new("files@1:write", RiskClass::WriteReversible);
    let d = c.eval_judged(JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Ask, "judge"));
    assert_eq!(d.reason, "judge_ask");
}

#[test]
fn files_delete_asks_every_time_with_the_default_rule() {
    // The grant alone allows: it is the default always-ask rule that makes a delete ask.
    assert_eq!(FilesCase::delete().eval().outcome, Outcome::Allow);

    let mut c = FilesCase::delete().with_default_rule();
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    assert_eq!(d.reason, "always_ask_rule");
    c.approved = true;
    assert_eq!(c.eval().outcome, Outcome::Allow);

    // Another agent's rule does not apply.
    let mut other = files_delete_rule();
    other.scope_ref = Some("OTHER".to_string());
    let mut c = FilesCase::delete();
    c.rules.push(other);
    assert_eq!(c.eval().outcome, Outcome::Allow);
}

#[test]
fn tainted_files_delete_asks() {
    let mut c = FilesCase::delete().with_default_rule().tainted();
    assert_eq!(c.eval().reason, "always_ask_rule");
    // An approval satisfies both the always-ask rule and taint, as for any other tool.
    c.approved = true;
    assert_eq!(c.eval().outcome, Outcome::Allow);
    // Without the rule taint still asks.
    let d = FilesCase::delete().tainted().eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn taint_applies_to_any_internal_destination() {
    let args = json!({});
    let domains = vec!["internal:other".to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "other@1:wipe",
        destination: "internal:other",
        host: None,
        arguments: &args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    let d = apply_taint(&ctx, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    // An untainted action, and a non-ALLOW decision, pass through.
    let clean = EvalCtx { taint: &[], ..ctx };
    let d = apply_taint(&clean, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(d.outcome, Outcome::Allow);
    let d = apply_taint(&ctx, Decision::block(STAGE_MODE, "x"));
    assert_eq!(d.outcome, Outcome::Block);
}

#[test]
fn unattended_files_delete_is_denied_even_when_approved() {
    let mut c = FilesCase::delete().with_default_rule();
    c.unattended = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "unattended_high_risk");
    c.approved = true;
    assert_eq!(c.eval().reason, "unattended_high_risk");
    c.rules.clear();
    assert_eq!(c.eval().reason, "unattended_high_risk");
}

#[test]
fn proactive_files_delete_never_executes() {
    // The always-ask rule asks first; once approved the mode check blocks it.
    let mut c = FilesCase::delete().with_default_rule();
    c.mode = AgentMode::Proactive;
    assert_eq!(c.eval().outcome, Outcome::Ask);
    c.approved = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
    assert_eq!(d.reason, "proactive_write_blocked");
    c.rules.clear();
    c.approved = false;
    assert_eq!(c.eval().reason, "proactive_write_blocked");
}

#[test]
fn files_actions_by_risk_under_taint() {
    for tool in ["files@1:read", "files@1:list"] {
        let c = FilesCase::new(tool, RiskClass::Read).tainted();
        assert_eq!(c.eval().outcome, Outcome::Allow, "{tool}");
    }
    let write = || FilesCase::new("files@1:write", RiskClass::WriteReversible);
    assert_eq!(write().eval().outcome, Outcome::Allow);
    // Reversible internal:files writes are exempt from the tainted ASK.
    assert_eq!(write().tainted().eval().outcome, Outcome::Allow);
}

#[test]
fn tainted_reversible_write_to_internal_files_is_allowed() {
    let d = FilesCase::new("files@1:write", RiskClass::WriteReversible)
        .tainted()
        .eval();
    assert_eq!(d.outcome, Outcome::Allow, "{}", d.reason);
}

#[test]
fn tainted_irreversible_write_asks_and_unattended_is_denied() {
    let d = FilesCase::delete().tainted().eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    let mut c = FilesCase::delete().tainted();
    c.unattended = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "unattended_high_risk");
}

#[test]
fn tainted_write_to_other_internal_destination_asks() {
    let args = json!({});
    let domains = vec!["internal:other".to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "other@1:write",
        destination: "internal:other",
        host: None,
        arguments: &args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    let d = apply_taint(&ctx, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn internal_files_destination_is_narrow() {
    let files = vec!["internal:files".to_string()];
    let taint = vec!["web".to_string()];
    let d = internal_eval("files@1:write", "internal:files", &files, &taint);
    assert_eq!(d.outcome, Outcome::Allow, "{}", d.reason);
    for (tool, dest, domains) in [
        ("files@1:write", "internal:other", files.clone()),
        (
            "files@1:write",
            "internal:files",
            vec!["example.com".to_string()],
        ),
        ("files@1:write", "internal:files", vec![]),
        ("mail@1:send", "internal:files", files.clone()),
    ] {
        let d = internal_eval(tool, dest, &domains, &taint);
        assert_eq!(
            stage_of(&d),
            (Outcome::Block, "hard_rules"),
            "{tool} {dest}"
        );
        assert_eq!(d.reason, "destination_invalid");
    }
}
