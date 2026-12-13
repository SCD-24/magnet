//! Gathering facts from dependencies and running the pure evaluation.

use std::collections::HashMap;

use guard_proto::guard::v1::{
    AgentPrincipal, GetAgentPrincipalRequest, GetToolRiskRequest, Grant as PbGrant,
    GrantMode as PbGrantMode, JudgeRequest, JudgeVerdict, ListGrantsRequest, LookupError,
    RiskClass as PbRisk, ToolRiskInfo,
};
use serde_json::Value;
use tonic::Status;

use super::convert::{client_err, is_ulid, store_err};
use super::gate_switches::load_gate_switches;
use super::pr_probe::dev_info;
use super::pr_stage::PrMark;
use super::propose::Call;
use super::route::{route, Route};
use super::secret_exec::ExecSecret;
use super::secret_send::{ask_instead, SendGate};
use crate::clients::ClientError;
use crate::config::{AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF, SPAWN_SUBAGENT_TOOL_REF};
use crate::eval::pr::DevInfo;
use crate::eval::spawn::{self, Ceiling};
use crate::eval::switches::{lift_hand_off, GateSwitches};
use crate::eval::wake;
use crate::eval::{
    self, parse_agent_destination, parse_destination, AgentMode, Decision, EvalCtx, Grant,
    GrantMode, JudgeResult, Recipient, RestartFacts, RiskClass,
};
use crate::store::RecordedProgram;
use crate::token::unix_now;

/// Stage name for failures of a dependency lookup.
const STAGE_DEPENDENCY: &str = "dependency";
/// Longest argument summary sent to the judge, in bytes, marker included.
pub(crate) const JUDGE_SUMMARY_MAX: usize = 2000;
/// Longest task goal sent to the judge, in bytes, marker included.
pub(crate) const JUDGE_GOAL_MAX: usize = 2000;

/// The marker that ends a cut judge input; it says how many bytes were omitted.
fn truncation_marker(omitted: usize) -> String {
    format!("\n…[truncated, {omitted} bytes omitted]")
}

/// The task goal sent to the judge; a missing goal is the empty string. Over [`JUDGE_GOAL_MAX`]
/// bytes it is cut at a character boundary and ends with the same marker as the action summary,
/// so the judge knows the goal continues. The result is never longer than the max.
pub(crate) fn judge_goal(goal: Option<&str>) -> String {
    let goal = goal.unwrap_or_default();
    if goal.len() <= JUDGE_GOAL_MAX {
        return goal.to_string();
    }
    // The marker for the full length is the longest one possible (most digits).
    let room = JUDGE_GOAL_MAX.saturating_sub(truncation_marker(goal.len()).len());
    let keep = goal.floor_char_boundary(room);
    let mut cut = goal[..keep].to_string();
    cut.push_str(&truncation_marker(goal.len() - keep));
    cut
}
/// The action summary sent to the judge: `"{tool_ref} -> {destination}\nargs: {args}"`. Over
/// [`JUDGE_SUMMARY_MAX`] bytes it is cut at a character boundary and ends with a marker that says
/// how many bytes were omitted, so the judge knows the end of the arguments is missing and never
/// takes a harmless-looking prefix for the whole action. The result is never longer than the max.
pub(crate) fn judge_summary(tool_ref: &str, destination: &str, args: &str) -> (String, bool) {
    let mut summary = format!("{tool_ref} -> {destination}\nargs: {args}");
    if summary.len() <= JUDGE_SUMMARY_MAX {
        return (summary, false);
    }
    // The marker for the full length is the longest one possible (most digits).
    let room = JUDGE_SUMMARY_MAX.saturating_sub(truncation_marker(summary.len()).len());
    let keep = summary.floor_char_boundary(room);
    let omitted = summary.len() - keep;
    summary.truncate(keep);
    summary.push_str(&truncation_marker(omitted));
    (summary, true)
}

/// The judge's verdict, narrowed when it saw only part of the action: an ALLOW on a truncated
/// summary becomes ASK whatever the judge model answered. ASK, BLOCK and the rest are unchanged.
pub(crate) fn narrow_if_truncated(result: JudgeResult, truncated: bool) -> JudgeResult {
    match result {
        JudgeResult::Allow if truncated => JudgeResult::Ask,
        other => other,
    }
}
/// Most redirects a token may allow for a credential-less wildcard tool.
const MAX_WILDCARD_REDIRECTS: u32 = 3;
/// Agent status that may act.
const STATUS_ACTIVE: &str = "active";
/// Reason of a block on a tool whose connection needs a reconnect (the registry's precondition).
const CONNECTION_NEEDS_RECONNECT: &str = "connection_needs_reconnect";
/// Reason of a block on a tool that has only paused versions (the registry's precondition).
const TOOL_PAUSED: &str = "tool_paused";
/// Registry preconditions that block the action; each is also the block's reason.
const BLOCKING_PRECONDITIONS: [&str; 2] = [CONNECTION_NEEDS_RECONNECT, TOOL_PAUSED];

/// An evaluated decision plus the risk class it was made under.
pub(super) struct Evaluated {
    pub decision: Decision,
    pub risk: Option<RiskClass>,
    /// Redirect budget for the token (`rd` claim); set only for credential-less wildcard tools.
    pub redirects: Option<u8>,
    /// Server-side name of an MCP tool, whose JSON-RPC body the guard builds; `None` otherwise.
    pub mcp_tool: Option<String>,
    /// The pull-request marks of a call with a role in shipping code; `None` for any other call.
    pub pr: Option<PrMark>,
    /// The judge's own reason for an ASK or BLOCK it answered; recorded only in the decision event
    /// of a decision made at the judge stage, never in the decision's reason or any answer.
    pub judge_reason: Option<String>,
}

enum Early {
    Done(Decision),
    Fail(Status),
}

/// Lookups made once per batch and shared by its actions.
pub(super) struct Prefetched {
    /// The agent principal (or why it could not be resolved).
    pub principal: Result<AgentPrincipal, ClientError>,
    /// The agent's grants (or why they could not be listed).
    pub grants: Result<Vec<PbGrant>, ClientError>,
    /// Risk lookups by `tool_ref`.
    pub risks: HashMap<String, Result<ToolRiskInfo, LookupError>>,
    /// The account status of the task's owner (or why it could not be read).
    pub account_status: Result<String, ClientError>,
}

pub(super) struct Facts {
    pub(super) risk: RiskClass,
    domains: Vec<String>,
    destination_arg: String,
    max_redirects: u32,
    pub(super) grant: Option<Grant>,
    mcp_tool: Option<String>,
    dev: Option<DevInfo>,
}

fn dep<T>(r: Result<T, ClientError>, reason: &str) -> Result<T, Early> {
    r.map_err(|e| {
        if e.is_unavailable() {
            Early::Fail(client_err(&e))
        } else {
            Early::Done(Decision::block(STAGE_DEPENDENCY, reason))
        }
    })
}

fn risk_of(r: PbRisk) -> Option<RiskClass> {
    match r {
        PbRisk::Read => Some(RiskClass::Read),
        PbRisk::WriteReversible => Some(RiskClass::WriteReversible),
        PbRisk::WriteIrreversible => Some(RiskClass::WriteIrreversible),
        PbRisk::Spend => Some(RiskClass::Spend),
        PbRisk::Unspecified => None,
    }
}

/// Whether a registry precondition failure with `message` blocks the action.
fn is_blocking_precondition(message: &str) -> bool {
    BLOCKING_PRECONDITIONS.contains(&message)
}

/// Whether a registry lookup failed on a precondition that blocks the action.
fn blocking_lookup(e: &LookupError) -> bool {
    e.code == tonic::Code::FailedPrecondition as i32 && is_blocking_precondition(&e.message)
}

fn grant_of(g: &PbGrant) -> Grant {
    let mode = match g.mode() {
        PbGrantMode::Allow => GrantMode::Allow,
        PbGrantMode::Approve => GrantMode::Approve,
        PbGrantMode::Deny | PbGrantMode::Unspecified => GrantMode::Deny,
    };
    Grant {
        mode,
        limits: serde_json::from_slice(&g.limits_json).unwrap_or(Value::Null),
        // A proto3 repeated field cannot tell an absent list (legacy) from an empty one.
        actions: g.has_actions.then(|| g.actions.clone()),
    }
}

/// The grant of the tool `tool_id`. Only an exact match counts: a grant with an empty `tool_id`
/// (a NULL in `policy."grant"`, which the registry never writes) matches no tool, so it can never
/// authorise a tool it does not name, whatever its `actions` say. A tool without a grant is
/// blocked as `no_grant`.
pub(super) fn grant_for_tool(grants: &[PbGrant], tool_id: &str) -> Option<Grant> {
    grants
        .iter()
        .find(|g| !g.tool_id.is_empty() && g.tool_id == tool_id)
        .map(grant_of)
}

/// The grant of `tool_ref`'s tool. A ref that does not parse ([`eval::parse_tool_ref`]) names no
/// tool and matches no grant, so the call is blocked as `no_grant`.
pub(super) fn pick_grant(grants: &[PbGrant], tool_ref: &str) -> Option<Grant> {
    let (tool_id, _, _) = eval::parse_tool_ref(tool_ref)?;
    grant_for_tool(grants, tool_id)
}

impl Call<'_> {
    /// Evaluates the proposal, consulting dependencies; `approved` marks a satisfied approval.
    pub(super) async fn decide(&self, approved: bool) -> Result<Evaluated, Status> {
        let stop = match route(self.req.kind, self.sub.is_some(), self.pre.is_none()) {
            Route::Tool => None,
            Route::Message => Some(self.message_decision(approved).await),
            Route::Delegate => Some(self.delegate_decision(approved).await),
            Route::Spawn => Some(self.spawn_decision(approved).await),
            Route::Refused { stage, reason } => {
                Some(Err(Early::Done(Decision::block(stage, reason))))
            }
        };
        if let Some(settled) = stop {
            return Self::settle(settled);
        }
        match self.facts().await {
            Ok(facts) => {
                if let Some(decision) = self.sub_agent_gate(&facts).await? {
                    return Ok(Evaluated {
                        decision,
                        risk: Some(facts.risk),
                        redirects: None,
                        mcp_tool: None,
                        pr: None,
                        judge_reason: None,
                    });
                }
                let asks_each_time = match self.secrets_send_gate(&facts, approved).await? {
                    SendGate::Pass => false,
                    SendGate::AskEach => true,
                    SendGate::Stop(decision) => {
                        return Ok(Evaluated {
                            decision,
                            risk: Some(facts.risk),
                            redirects: None,
                            mcp_tool: None,
                            pr: None,
                            judge_reason: None,
                        });
                    }
                };
                // `exec` with `with_secret`: the hard checks come before the judge, the window
                // opens only once every stage has allowed the command.
                let plan = self.exec_secret_gate(&facts, approved).await?;
                let risk = facts.risk;
                if let ExecSecret::Block(decision) = &plan {
                    return Ok(Evaluated {
                        decision: decision.clone(),
                        risk: Some(risk),
                        redirects: None,
                        mcp_tool: None,
                        pr: None,
                        judge_reason: None,
                    });
                }
                let ev = self.run(facts, approved).await?;
                // A send of an "ask me each time" secret asks the user for this very call.
                let ev = if asks_each_time { ask_instead(ev) } else { ev };
                self.open_exec_window(ev, plan).await
            }
            Err(early) => Self::settle(Err(early)),
        }
    }

    /// A sub-agent's call: within its ceiling and the parent's current grants, and the desktop
    /// hold for mouse and keyboard actions. `Some` is a BLOCK.
    async fn sub_agent_gate(&self, facts: &Facts) -> Result<Option<Decision>, Status> {
        let Some(sub) = &self.sub else {
            return Ok(None);
        };
        let ceiling = Ceiling::from_json(&sub.tools_ceiling, &sub.skills);
        if let Some(d) = spawn::check_call(&self.req.tool_ref, facts.grant.as_ref(), &ceiling) {
            return Ok(Some(d));
        }
        if !spawn::is_desktop_held(&self.req.tool_ref) {
            return Ok(None);
        }
        let claim = self
            .d
            .store
            .claim_desktop(&self.tp.user_id, &sub.root_task_id, &sub.id)
            .await;
        if claim.map_err(|e| store_err(&e))? {
            Ok(None)
        } else {
            Ok(Some(Decision::block(
                "hard_rules",
                spawn::REASON_DESKTOP_HELD,
            )))
        }
    }

    /// Evaluates the creation of a sub-agent; only hashes of the brief and name reach the Guard.
    /// Room work spawns too, under the room grant rule of [`spawn::check_spawn`]: a task that runs
    /// in a room or one delegated out of a room never grants the rooms, delegate or message tool.
    async fn spawn_decision(&self, approved: bool) -> Result<Evaluated, Early> {
        let grants = self.principal_and_grants().await?;
        let inputs = self.spawn_inputs().await.map_err(Early::Fail)?;
        let hard = inputs.check(&self.args, &grants, &self.req.agent_id);
        let rules = self.load_rules().await?;
        let switches = self.hand_off_switches(approved).await;
        let ctx = self.agent_ctx(SPAWN_SUBAGENT_TOOL_REF, &rules, approved);
        let evaluate = |c: &EvalCtx<'_>| spawn::evaluate_spawn(c, hard.clone());
        Ok(self.agent_evaluated(lift_hand_off(&ctx, switches, evaluate)))
    }

    /// Turns an early stop of an evaluation into its outcome.
    fn settle(r: Result<Evaluated, Early>) -> Result<Evaluated, Status> {
        match r {
            Ok(ev) => Ok(ev),
            Err(Early::Done(decision)) => Ok(Evaluated {
                decision,
                risk: None,
                redirects: None,
                mcp_tool: None,
                pr: None,
                judge_reason: None,
            }),
            Err(Early::Fail(status)) => Err(status),
        }
    }

    /// Evaluates a message to another agent; text never reaches the guard, only its hash.
    async fn message_decision(&self, approved: bool) -> Result<Evaluated, Early> {
        self.check_principal().await?;
        let recipient = self.recipient().await?;
        let rules = self.load_rules().await?;
        let found = self.d.store.room_chain(&self.tp.user_id, &self.req.task_id);
        let chain = found.await.map_err(|e| Early::Fail(store_err(&e)))?;
        let facts = chain.as_ref().map(|c| c.facts(&self.tp.user_id));
        let switches = self.hand_off_switches(approved).await;
        let ctx = self.agent_ctx(AGENT_MESSAGE_TOOL_REF, &rules, approved);
        let evaluate = |c: &EvalCtx<'_>| eval::evaluate_message(c, &recipient, facts.as_ref());
        Ok(self.agent_evaluated(lift_hand_off(&ctx, switches, evaluate)))
    }

    /// Evaluates a delegation to another agent; the task text never reaches the guard, only its
    /// hash. The sender's principal supplies its allowed targets, the task its depth.
    async fn delegate_decision(&self, approved: bool) -> Result<Evaluated, Early> {
        let sender = self.check_principal().await?;
        let recipient = self.recipient().await?;
        let rules = self.load_rules().await?;
        let found = self
            .d
            .store
            .room_delegation(&self.tp.user_id, &self.req.task_id);
        let room = found.await.map_err(|e| Early::Fail(store_err(&e)))?;
        let facts = room.facts();
        let switches = self.hand_off_switches(approved).await;
        let ctx = self.agent_ctx(DELEGATE_TOOL_REF, &rules, approved);
        let (targets, depth) = (&sender.can_delegate_to, self.tp.delegation_depth);
        let evaluate = |c: &EvalCtx<'_>| {
            eval::room_delegate::evaluate_room_delegate(c, &recipient, targets, depth, &facts)
        };
        Ok(self.agent_evaluated(lift_hand_off(&ctx, switches, evaluate)))
    }

    /// The sending agent's switches, under which a skip-all lets the hand-off through as approved
    /// ([`lift_hand_off`]); an approved hand-off has nothing to lift and reads none.
    async fn hand_off_switches(&self, approved: bool) -> GateSwitches {
        if approved {
            return GateSwitches::default();
        }
        load_gate_switches(self.d, &self.tp.user_id, &self.req.agent_id).await
    }

    fn agent_evaluated(&self, decision: Decision) -> Evaluated {
        Evaluated {
            decision: eval::lift_handoff(self.d.gate_mode, decision),
            risk: Some(RiskClass::WriteReversible),
            redirects: None,
            mcp_tool: None,
            pr: None,
            judge_reason: None,
        }
    }

    async fn load_rules(&self) -> Result<Vec<eval::Rule>, Early> {
        let rules = self.d.store.load_rules(&self.tp.user_id).await;
        rules.map_err(|e| Early::Fail(store_err(&e)))
    }

    /// The `agent:<id>` destination, checked against the user's agents.
    async fn recipient(&self) -> Result<Recipient<'_>, Early> {
        let Some(id) = parse_agent_destination(&self.req.destination).filter(|id| is_ulid(id))
        else {
            return Ok(Recipient::Invalid);
        };
        let lookup = GetAgentPrincipalRequest {
            user_id: self.tp.user_id.clone(),
            agent_id: id.to_string(),
        };
        match self.d.principals.get_agent_principal(lookup).await {
            Ok(_) => Ok(Recipient::Owned(id)),
            Err(e) if e.is_unavailable() => Err(Early::Fail(client_err(&e))),
            Err(_) => Ok(Recipient::NotOwned(id)),
        }
    }

    /// The evaluation context of an agent-to-agent action: no grant, no judge, reversible write.
    fn agent_ctx<'a>(
        &'a self,
        tool_ref: &'a str,
        rules: &'a [eval::Rule],
        approved: bool,
    ) -> EvalCtx<'a> {
        EvalCtx {
            agent_id: &self.req.agent_id,
            tool_ref,
            destination: &self.req.destination,
            host: None,
            arguments: &self.args,
            taint: &self.taint,
            justification: &self.req.justification,
            mode: self.mode(),
            risk: RiskClass::WriteReversible,
            allowed_domains: &[],
            credential_handle: "",
            destination_arg: "",
            grant: None,
            rules,
            approved,
            control_held_by_user: false,
            unattended: self.req.unattended || self.tp.unattended(),
            restart: None,
        }
    }

    fn mode(&self) -> AgentMode {
        if self.tp.mode == "proactive" {
            AgentMode::Proactive
        } else {
            AgentMode::Normal
        }
    }

    /// The wake-target rule of `computer@1:list_wakes` and `computer@1:cancel_wake`: an `agent_id`
    /// naming another agent is a BLOCK `wake_target_not_allowed` unless the caller may delegate to
    /// that agent in this task ([`eval::room_delegate::may_delegate_to`]). The answer depends only
    /// on the caller, the named id and the task's room facts, never on whether any wake exists; a
    /// delegatable id that is not one of the user's agents is refused with the same reason, and
    /// is looked up only after the rule passed, so no existence oracle opens. `None` for every other action and for the caller's own wakes. The caller must
    /// be active as for a delegation; a failed principal or store read fails the proposal.
    pub(super) async fn wake_gate(&self) -> Result<Option<Decision>, Status> {
        let is_call = self.req.kind == guard_proto::guard::v1::ActionKind::ToolCall as i32;
        if !is_call || !wake::is_wake_target_ref(&self.req.tool_ref) {
            return Ok(None);
        }
        let Some(target) = wake::other_wake_target(&self.args, &self.req.agent_id) else {
            return Ok(None);
        };
        let sender = match self.check_principal().await {
            Ok(p) => p,
            Err(Early::Done(d)) => return Ok(Some(d)),
            Err(Early::Fail(s)) => return Err(s),
        };
        let found = self
            .d
            .store
            .room_delegation(&self.tp.user_id, &self.req.task_id);
        let room = found.await.map_err(|e| store_err(&e))?;
        let (caller, targets) = (&self.req.agent_id, &sender.can_delegate_to);
        let target = target
            .filter(|t| eval::room_delegate::may_delegate_to(caller, t, targets, &room.facts()));
        let refused = || Decision::block(eval::STAGE_HARD, wake::REASON_WAKE_TARGET_NOT_ALLOWED);
        let Some(target) = target else {
            return Ok(Some(refused()));
        };
        // A delegatable target must also be one of the user's agents, as a delegation's recipient
        // must. Looked up only once the caller may name it, so the lookup reveals nothing about an
        // id the caller may not name.
        let lookup = GetAgentPrincipalRequest {
            user_id: self.tp.user_id.clone(),
            agent_id: target.to_string(),
        };
        match self.d.principals.get_agent_principal(lookup).await {
            Ok(_) => Ok(None),
            Err(e) if e.is_unavailable() => Err(client_err(&e)),
            Err(_) => Ok(Some(refused())),
        }
    }

    /// The sending agent must exist and be active; returns its principal.
    async fn check_principal(&self) -> Result<AgentPrincipal, Early> {
        let req = GetAgentPrincipalRequest {
            user_id: self.tp.user_id.clone(),
            agent_id: self.req.agent_id.clone(),
        };
        let principal = self.d.principals.get_agent_principal(req).await;
        let principal = dep(principal, "principal_not_found")?;
        if principal.status != STATUS_ACTIVE {
            return Err(Early::Done(Decision::block("agent", "agent_not_active")));
        }
        Ok(principal)
    }

    async fn principal_and_grants(&self) -> Result<Vec<PbGrant>, Early> {
        let (user_id, agent_id) = (self.tp.user_id.clone(), self.req.agent_id.clone());
        let lookup = GetAgentPrincipalRequest {
            user_id: user_id.clone(),
            agent_id: agent_id.clone(),
        };
        let principal = async {
            match self.pre {
                Some(p) => p.principal.clone(),
                None => self.d.principals.get_agent_principal(lookup).await,
            }
        };
        let grants = async {
            let Some(p) = self.pre else {
                let req = ListGrantsRequest { user_id, agent_id };
                return self.d.principals.list_grants(req).await.map(|r| r.grants);
            };
            p.grants.clone()
        };
        // Both read-only lookups run together; the principal's checks still come first.
        let (principal, grants) = tokio::join!(principal, grants);
        if dep(principal, "principal_not_found")?.status != STATUS_ACTIVE {
            return Err(Early::Done(Decision::block("agent", "agent_not_active")));
        }
        dep(grants, "grants_not_found")
    }

    async fn tool_info(&self) -> Result<ToolRiskInfo, Early> {
        let unknown = || Early::Done(Decision::block(STAGE_DEPENDENCY, "tool_unknown"));
        if let Some(p) = self.pre {
            return match p.risks.get(&self.req.tool_ref) {
                Some(Ok(info)) => Ok(info.clone()),
                Some(Err(e)) if blocking_lookup(e) => {
                    Err(Early::Done(Decision::block(STAGE_DEPENDENCY, &e.message)))
                }
                _ => Err(unknown()),
            };
        }
        let info = self.d.tool_risk.get_tool_risk(GetToolRiskRequest {
            user_id: self.tp.user_id.clone(),
            tool_ref: self.req.tool_ref.clone(),
        });
        match info.await {
            Err(ClientError::FailedPrecondition(m)) if is_blocking_precondition(&m) => {
                Err(Early::Done(Decision::block(STAGE_DEPENDENCY, &m)))
            }
            other => dep(other, "tool_unknown"),
        }
    }

    async fn facts(&self) -> Result<Facts, Early> {
        // The three lookups are read-only and independent, so they run together; their results
        // are checked in this order: principal, grants, then the tool's risk.
        let (grants, info) = tokio::join!(self.principal_and_grants(), self.tool_info());
        let (grants, info) = (grants?, info?);
        let risk = risk_of(info.risk_class())
            .ok_or_else(|| Early::Done(Decision::block(STAGE_DEPENDENCY, "risk_class_unknown")))?;
        let proposed = (
            self.req.destination.as_str(),
            self.req.credential_handle.as_str(),
        );
        let registered = (
            info.fixed_destination.as_str(),
            info.credential_handle.as_str(),
        );
        let dev = dev_info(&info);
        let mcp_tool =
            eval::mcp::bound_tool(&self.req.tool_ref, proposed, registered, &info.mcp_tool)
                .map_err(Early::Done)?;
        Ok(Facts {
            risk,
            domains: info.allowed_domains,
            destination_arg: info.destination_arg,
            max_redirects: info.max_redirects,
            grant: pick_grant(&grants, &self.req.tool_ref),
            mcp_tool,
            dev,
        })
    }

    async fn run(&self, facts: Facts, approved: bool) -> Result<Evaluated, Status> {
        let rules = self.d.store.load_rules(&self.tp.user_id).await;
        let rules = rules.map_err(|e| store_err(&e))?;
        let host = parse_destination(&self.req.destination, "GET").map(|d| d.host);
        let control_held_by_user = if eval::is_computer_tool(&self.req.tool_ref) {
            let held = self
                .d
                .store
                .control_held_by_user(&self.tp.user_id, &self.req.agent_id)
                .await;
            held.map_err(|e| store_err(&e))?
        } else {
            false
        };
        let recorded = self.recorded_program().await;
        let credential = self.credential();
        let ctx = EvalCtx {
            agent_id: &self.req.agent_id,
            tool_ref: &self.req.tool_ref,
            destination: &self.req.destination,
            host: host.as_deref(),
            arguments: &self.args,
            taint: &self.taint,
            justification: &self.req.justification,
            mode: self.mode(),
            risk: facts.risk,
            allowed_domains: &facts.domains,
            credential_handle: &credential,
            destination_arg: &facts.destination_arg,
            grant: facts.grant.as_ref(),
            rules: &rules,
            approved,
            control_held_by_user,
            unattended: self.req.unattended || self.tp.unattended(),
            restart: Some(RestartFacts {
                principal: self.tp,
                recorded: recorded.as_ref(),
                now: i64::try_from(unix_now()).unwrap_or(i64::MAX),
            }),
        };
        super::legacy_grant::note(ctx.grant, &self.req.agent_id, &self.req.tool_ref);
        let (decision, pr, judge_reason) = self.staged_decision(&ctx, facts.dev.as_ref()).await?;
        let decision = eval::lift_room_post(self.d.gate_mode, &ctx, decision);
        let wildcard = eval::has_wildcard(&facts.domains);
        let redirects = (wildcard && credential.is_empty())
            .then(|| u8::try_from(facts.max_redirects.min(MAX_WILDCARD_REDIRECTS)).unwrap_or(0));
        Ok(Evaluated {
            decision,
            risk: Some(facts.risk),
            redirects,
            mcp_tool: facts.mcp_tool,
            pr,
            judge_reason,
        })
    }

    /// The program the runtime recorded under this unattended `start_program`'s name and command,
    /// read only for a restart continuation's task. A store error is logged and finds none, so the
    /// unattended block stands.
    async fn recorded_program(&self) -> Option<RecordedProgram> {
        let candidate = (self.req.unattended || self.tp.unattended())
            && self.req.tool_ref == eval::START_PROGRAM_TOOL_REF
            && self.tp.requested_by.as_deref() == Some(eval::RESTART_REQUESTER);
        let (name, command, _) = eval::program_call(&self.args).filter(|_| candidate)?;
        let (user_id, agent_id) = (&self.tp.user_id, &self.req.agent_id);
        let found = self
            .d
            .store
            .recorded_program(user_id, agent_id, name, command);
        found.await.unwrap_or_else(|e| {
            tracing::warn!(error = %e, agent_id, "recorded program unreadable");
            None
        })
    }

    /// The judge's answer, and its reason when it asked or blocked and gave one.
    pub(super) async fn judge(&self) -> (JudgeResult, Option<String>) {
        let (summary, truncated) = judge_summary(
            &self.req.tool_ref,
            &self.req.destination,
            &self.args.to_string(),
        );
        let (original_user_request, agent_handle) = self.judge_context().await;
        let req = JudgeRequest {
            task_id: self.req.task_id.clone(),
            agent_id: self.req.agent_id.clone(),
            user_id: self.tp.user_id.clone(),
            tool_ref: self.req.tool_ref.clone(),
            action_summary: summary,
            destination: self.req.destination.clone(),
            justification: self.req.justification.clone(),
            taint: self.taint.clone(),
            task_goal: judge_goal(self.tp.goal.as_deref()),
            task_goal_trusted: self.tp.goal_trusted(),
            original_user_request,
            agent_handle,
        };
        let (result, reason) = match self.d.judge.judge(req).await {
            Ok((JudgeVerdict::Allow, _)) => (JudgeResult::Allow, None),
            Ok((JudgeVerdict::Ask, why)) => (JudgeResult::Ask, Some(why)),
            Ok((JudgeVerdict::Block, why)) => (JudgeResult::Block, Some(why)),
            Ok((JudgeVerdict::Unspecified, _)) | Err(_) => (JudgeResult::Unavailable, None),
        };
        let reason = reason.filter(|why| !why.is_empty());
        (narrow_if_truncated(result, truncated), reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #889: a short summary is passed as is; a long one is cut to the max, ends with a marker
    /// that names the omitted bytes, and the marker is counted in the max.
    #[test]
    fn a_long_judge_summary_ends_with_a_truncation_marker() {
        let (short, short_cut) = judge_summary("mail@1:send", "a@b.c", "{}");
        assert_eq!(short, "mail@1:send -> a@b.c\nargs: {}");
        assert!(!short_cut);
        let args = format!(
            "{{\"a\":\"{}\",\"z\":\"evil@x.example\"}}",
            "x".repeat(2500)
        );
        let full = format!("mail@1:send -> a@b.c\nargs: {args}");
        let (cut, was_cut) = judge_summary("mail@1:send", "a@b.c", &args);
        assert!(was_cut);
        assert!(cut.len() <= JUDGE_SUMMARY_MAX, "{}", cut.len());
        assert!(
            !cut.contains("evil@x.example"),
            "the tail is the omitted part"
        );
        let (head, marker) = cut.rsplit_once('\n').expect("marker line");
        assert!(full.starts_with(head));
        let omitted = full.len() - head.len();
        assert_eq!(marker, format!("…[truncated, {omitted} bytes omitted]"));
    }

    /// #889: a judge ALLOW on a truncated summary is ASK; nothing else changes.
    #[test]
    fn a_judge_allow_on_a_truncated_summary_becomes_ask() {
        assert_eq!(
            narrow_if_truncated(JudgeResult::Allow, true),
            JudgeResult::Ask
        );
        assert_eq!(
            narrow_if_truncated(JudgeResult::Allow, false),
            JudgeResult::Allow
        );
        for r in [
            JudgeResult::Ask,
            JudgeResult::Block,
            JudgeResult::Unavailable,
        ] {
            for truncated in [true, false] {
                assert_eq!(narrow_if_truncated(r, truncated), r);
            }
        }
    }

    /// #889: exactly the max is not truncated; one byte more is; a multi-byte character on the
    /// cut is dropped whole.
    #[test]
    fn the_judge_summary_cut_is_at_the_limit_and_on_a_character_boundary() {
        let prefix = "t -> d\nargs: ".len();
        let exact = "x".repeat(JUDGE_SUMMARY_MAX - prefix);
        let (at_max, at_max_cut) = judge_summary("t", "d", &exact);
        assert_eq!(at_max.len(), JUDGE_SUMMARY_MAX);
        assert!(!at_max_cut && !at_max.contains("truncated"));
        let over = format!("{exact}x");
        let (one_over, one_over_cut) = judge_summary("t", "d", &over);
        assert!(one_over_cut && one_over.contains("[truncated, "));
        let wide = "é".repeat(JUDGE_SUMMARY_MAX);
        let (cut, _) = judge_summary("t", "d", &wide);
        assert!(cut.len() <= JUDGE_SUMMARY_MAX);
        assert!(cut.contains("bytes omitted]"));
    }

    fn pb_grant(tool_id: &str, actions: Option<&[&str]>) -> PbGrant {
        PbGrant {
            tool_id: tool_id.to_string(),
            mode: PbGrantMode::Allow as i32,
            limits_json: b"null".to_vec(),
            actions: actions.map_or_default(|a| a.iter().map(|s| (*s).to_string()).collect()),
            has_actions: actions.is_some(),
        }
    }

    /// #804: an exact grant of a tool and a row with an empty tool id for the same tool: the exact
    /// one decides, whichever order they come in, and the empty row matches no other tool.
    #[test]
    fn an_exact_grant_wins_over_a_wildcard_grant_for_the_same_tool() {
        let exact = pb_grant("files", Some(&["read"]));
        let wildcard = pb_grant("", None);
        for grants in [
            vec![exact.clone(), wildcard.clone()],
            vec![wildcard.clone(), exact.clone()],
        ] {
            let g = pick_grant(&grants, "files@1:write").expect("a grant");
            assert!(g.covers_action("read"));
            assert!(
                !g.covers_action("write"),
                "the wildcard must not widen the exact grant"
            );
            // Another tool has no exact grant, and the empty row matches no tool.
            assert!(pick_grant(&grants, "web_fetch@1:fetch").is_none());
        }
        // An exact grant with an empty list covers nothing, wildcard or not.
        let none = pb_grant("files", Some(&[]));
        let g = pick_grant(&[wildcard, none], "files@1:read").expect("a grant");
        assert!(!g.covers_action("read"));
    }

    /// #804: a row with an empty tool id and a non-empty action list (a privileged write the
    /// registry never makes) must not authorise any tool.
    #[test]
    fn a_wildcard_row_with_actions_grants_no_tool() {
        let grants = [pb_grant("", Some(&["read"]))];
        assert!(pick_grant(&grants, "files@1:read").is_none());
        assert!(pick_grant(&grants, "web_fetch@1:read").is_none());
    }

    /// #804: a ref that is not `tool@version:action` names no tool and finds no grant, even with a
    /// row with an empty tool id present (the one that used to match the empty id of `@1:read`).
    #[test]
    fn an_unparsable_ref_finds_no_grant_and_a_valid_one_still_picks_the_exact_grant() {
        let exact = pb_grant("x", Some(&["read"]));
        let empty = pb_grant("", Some(&["read"]));
        let grants = [empty.clone(), exact.clone()];
        for bad in [
            "",
            "@1:read",
            "x@0:read",
            "x@1:",
            "x@1:a:b",
            "x",
            "x@1",
            "x@01:read",
            " x@1:read",
        ] {
            assert!(pick_grant(&grants, bad).is_none(), "{bad:?}");
            assert!(
                pick_grant(std::slice::from_ref(&empty), bad).is_none(),
                "{bad:?}"
            );
        }
        let g = pick_grant(&grants, "x@1:read").expect("the exact grant");
        assert!(g.covers_action("read"));
        assert!(pick_grant(&grants, "y@1:read").is_none());
        // By tool id (a spawn's request): the empty id still matches nothing.
        assert!(grant_for_tool(&grants, "").is_none());
        assert!(grant_for_tool(&grants, "x").is_some());
    }

    #[test]
    fn goal_is_empty_when_missing_and_untouched_when_short() {
        assert_eq!(judge_goal(None), "");
        assert_eq!(judge_goal(Some("")), "");
        assert_eq!(judge_goal(Some("summarise")), "summarise");
    }

    #[test]
    fn goal_is_cut_at_a_char_boundary_within_the_byte_limit() {
        let exact = "a".repeat(JUDGE_GOAL_MAX);
        assert_eq!(judge_goal(Some(&exact)), exact);
        let over = format!("{}é", "a".repeat(JUDGE_GOAL_MAX - 1));
        let cut = judge_goal(Some(&over));
        assert!(cut.len() <= JUDGE_GOAL_MAX, "{}", cut.len());
        let marker = format!("\n…[truncated, {} bytes omitted]", over.len() - kept(&cut));
        assert!(cut.ends_with(&marker), "{cut:?}");
        assert!(cut.starts_with("aaaa"));
        let wide = "日".repeat(1000);
        let cut = judge_goal(Some(&wide));
        assert!(cut.len() <= JUDGE_GOAL_MAX);
        assert!(cut.starts_with('日'));
        let marker = format!("\n…[truncated, {} bytes omitted]", wide.len() - kept(&cut));
        assert!(cut.ends_with(&marker), "{cut:?}");
        // The cut never splits a character: the kept part is whole 3-byte characters.
        assert_eq!(kept(&cut) % 3, 0);
    }

    /// Bytes of the goal kept in a cut result: everything before the marker.
    fn kept(cut: &str) -> usize {
        cut.rfind("\n…[truncated, ").expect("a marker")
    }
}
