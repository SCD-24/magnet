use std::collections::HashMap;

use exec_token::{body_hash, Claims, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
use guard_proto::guard::v1::{ActionOutcome, ExecuteRequest, HeadProbe, ToolRiskInfo};
use serde_json::Value;
use tonic::Status;

use super::convert::{new_ulid, store_err};
use super::decide::Evaluated;
use super::pr_stage::PrMark;
use super::propose::Call;
use super::record::TOKEN_ISSUER;
use crate::eval::mcp::mcp_envelope;
use crate::eval::pr::{self, BranchGate, DevInfo, PrRole, ProbeSpec};
use crate::eval::{parse_destination, Decision, Outcome, STAGE_HARD};
use crate::token;
use answer::{branch_of, pr_number, probe_args, read_answer, refs_differ, Probe, ProbeError};

mod answer;

pub const REASON_GATE_HEAD_MISMATCH: &str = "gate_head_mismatch";
pub const REASON_GATE_PROBE_FAILED: &str = "gate_probe_failed";
pub const REASON_GATE_BASE_MISMATCH: &str = "gate_base_mismatch";
pub const REASON_GATE_BASE_STALE: &str = "gate_base_stale";
const HEAD_SHA_KEY: &str = "head_sha";
const METHOD: &str = "POST";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct HeadPin {
    pub arg: String,
    pub sha: String,
}

pub(super) enum HeadCheck {
    Stop(ActionOutcome),
    Go(Option<HeadPin>),
}

enum Verdict {
    Go(Option<HeadPin>),
    Block(&'static str),
    Ask,
}

pub(super) fn dev_info(info: &ToolRiskInfo) -> Option<DevInfo> {
    let (args, host) = (info.dev_args.clone(), info.code_web_host.clone());
    let mut dev = DevInfo::new(&info.dev_role, args, host, info.fold_repo_case)?;
    dev.head_probe = info.head_probe.as_ref().map(spec);
    dev.base_probe = info.base_probe.as_ref().map(spec);
    Some(dev)
}

fn spec(p: &HeadProbe) -> ProbeSpec {
    ProbeSpec {
        mcp_tool: p.mcp_tool.clone(),
        args_json: p.args_json.clone(),
        sha_pointer: p.sha_pointer.clone(),
        ref_pointer: p.ref_pointer.clone(),
        base_ref_pointer: p.base_ref_pointer.clone(),
    }
}

fn call_values(dev: &DevInfo, args: &Value) -> HashMap<&'static str, Value> {
    let keys = [("owner", "$owner"), ("repo", "$repo"), ("head", "$head")];
    let keys = keys.into_iter().chain([("number", "$number")]);
    let value = |key: &str| args.get(dev.dev_args.get(key)?.as_str()).cloned();
    keys.filter_map(|(key, name)| Some((name, value(key)?)))
        .collect()
}

fn head_pin(dev: &DevInfo, args: &Value, head: &str) -> Result<Option<HeadPin>, &'static str> {
    let Some(arg) = dev.dev_args.get(HEAD_SHA_KEY) else {
        return Ok(None);
    };
    match args.get(arg.as_str()) {
        None => {}
        Some(sent) if sent.as_str().is_some_and(|s| s.eq_ignore_ascii_case(head)) => {}
        Some(_) => return Err(pr::REASON_PR_EXPECTED_HEAD_MISMATCH),
    }
    Ok(Some(HeadPin {
        arg: arg.clone(),
        sha: head.to_ascii_lowercase(),
    }))
}

enum Linked {
    Refs(Vec<String>),
    Unreadable,
}

fn arg_str<'a>(dev: &DevInfo, args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(dev.dev_args.get(key)?.as_str())?.as_str()
}

impl Call<'_> {
    pub(super) async fn pr_head_stop(&self, ev: &Evaluated) -> Result<HeadCheck, Status> {
        let Some(mark) = ev
            .pr
            .as_ref()
            .filter(|_| ev.decision.outcome == Outcome::Allow)
        else {
            return Ok(HeadCheck::Go(None));
        };
        let verdict = match mark.role {
            PrRole::OpenPr => self.open_check(mark).await,
            PrRole::MergePr => self.merge_check(mark).await?,
        };
        let decision = match verdict {
            Verdict::Go(pin) => return Ok(HeadCheck::Go(pin)),
            Verdict::Block(reason) => Decision::block(STAGE_HARD, reason),
            Verdict::Ask => Decision::ask(pr::STAGE_PR, pr::REASON_PR_APPROVAL),
        };
        let stopped = Evaluated {
            decision,
            risk: ev.risk,
            redirects: ev.redirects,
            mcp_tool: ev.mcp_tool.clone(),
            pr: ev.pr.clone(),
            judge_reason: None,
        };
        if stopped.decision.outcome == Outcome::Ask {
            return self.record_ask(&stopped).await.map(HeadCheck::Stop);
        }
        let out = self.record_block(&stopped.decision).await?;
        self.note_pr_block(&stopped).await;
        Ok(HeadCheck::Stop(out))
    }

    pub(super) async fn pr_ask_commit(&self, ev: &Evaluated) -> Result<Option<String>, Status> {
        let Some(mark) = ev.pr.as_ref().filter(|m| m.role == PrRole::MergePr) else {
            return Ok(None);
        };
        let any = self.d.store.dev_any_gate(&self.tp.user_id).await;
        if !any.map_err(|e| store_err(&e))? {
            return Ok(None);
        }
        let values = call_values(&mark.dev, &self.args);
        let head = self.run_probe(mark.dev.head_probe.as_ref(), &values).await;
        Ok(head.ok().map(|p| p.sha))
    }

    async fn open_check(&self, mark: &PrMark) -> Verdict {
        let facts = &mark.facts;
        if !facts.required && !mark.auto_allowed {
            return Verdict::Go(None);
        }
        let values = call_values(&mark.dev, &self.args);
        let head = self.run_probe(mark.dev.head_probe.as_ref(), &values).await;
        let gate_commit = facts.gate_commit.as_deref();
        let equal = head
            .as_ref()
            .is_ok_and(|p| gate_commit == Some(p.sha.as_str()));
        match (facts.required, head.is_ok(), equal) {
            (false, _, true) => return Verdict::Go(None),
            (false, _, false) => return Verdict::Ask,
            (true, false, _) => return Verdict::Block(REASON_GATE_PROBE_FAILED),
            (true, true, false) => return Verdict::Block(REASON_GATE_HEAD_MISMATCH),
            (true, true, true) => {}
        }
        let base_arg = arg_str(&mark.dev, &self.args, "base");
        if base_arg
            .zip(facts.base_ref.as_deref())
            .is_some_and(|(a, b)| a != b)
        {
            return Verdict::Block(REASON_GATE_BASE_MISMATCH);
        }
        let base = base_arg.or(facts.base_ref.as_deref());
        self.base_check(&mark.dev, facts, base, values).await
    }

    async fn linked_refs(&self, mark: &PrMark) -> Result<Linked, Status> {
        let number = self
            .args
            .get(mark.dev.dev_args.get("number").map_or("", String::as_str));
        let (Some(key), Some(number)) = (mark.repo_key.as_deref(), pr_number(number)) else {
            return Ok(Linked::Unreadable);
        };
        let read = self
            .d
            .store
            .work_item_pr_refs(&self.tp.user_id, key, number);
        read.await.map(Linked::Refs).map_err(|e| store_err(&e))
    }

    async fn merge_check(&self, mark: &PrMark) -> Result<Verdict, Status> {
        let user = &self.tp.user_id;
        let any = self.d.store.dev_any_gate(user).await;
        let any = any.map_err(|e| store_err(&e))?;
        let Linked::Refs(pinned) = self.linked_refs(mark).await? else {
            return Ok(Verdict::Block(pr::REASON_PR_ARGS_UNREADABLE));
        };
        if !any && pinned.is_empty() {
            return Ok(Verdict::Go(None));
        }
        let values = call_values(&mark.dev, &self.args);
        let probed = self.run_probe(mark.dev.head_probe.as_ref(), &values).await;
        let Ok(head) = probed else {
            return Ok(Verdict::Block(REASON_GATE_PROBE_FAILED));
        };
        if pinned.iter().any(|r| *r != head.sha) {
            return Ok(Verdict::Block(pr::REASON_WORK_ITEM_REF_MISMATCH));
        }
        let pin = match head_pin(&mark.dev, &self.args, &head.sha) {
            Ok(pin) => pin,
            Err(reason) => return Ok(Verdict::Block(reason)),
        };
        if !any {
            return Ok(Verdict::Go(pin));
        }
        let stored = self.d.store.approval_pr(user, &self.req.request_id).await;
        let stored = stored
            .map_err(|e| store_err(&e))?
            .and_then(|a| a.gate_commit);
        if stored.as_deref() != Some(head.sha.as_str()) {
            return Ok(Verdict::Block(pr::REASON_PR_APPROVAL_STALE));
        }
        let (Some(key), Some(head_ref)) = (mark.repo_key.as_deref(), head.head_ref.as_deref())
        else {
            return Ok(Verdict::Block(REASON_GATE_PROBE_FAILED));
        };
        let fold = mark.dev.fold_repo_case;
        let read = self
            .d
            .store
            .dev_branch_gate(user, &self.req.agent_id, key, head_ref, fold);
        let facts = read.await.map_err(|e| store_err(&e))?;
        let pushed = if facts.required && facts.passed() {
            let pushed = self
                .d
                .store
                .pushed(user, (key, fold), branch_of(head_ref), &head.sha);
            pushed.await.map_err(|e| store_err(&e))?
        } else {
            false
        };
        let gate = self
            .merge_gate(&mark.dev, &facts, (&head, pushed), values)
            .await;
        Ok(match gate {
            Verdict::Go(_) => Verdict::Go(pin),
            other => other,
        })
    }

    async fn merge_gate(
        &self,
        dev: &DevInfo,
        facts: &BranchGate,
        (head, pushed): (&Probe, bool),
        values: HashMap<&'static str, Value>,
    ) -> Verdict {
        let reason = if !facts.required {
            return Verdict::Go(None);
        } else if facts.plan_id.is_none() {
            pr::REASON_GATE_NO_PLAN
        } else if !facts.passed() {
            pr::REASON_GATE_NOT_PASSED
        } else if facts.gate_commit.as_deref() != Some(head.sha.as_str()) {
            REASON_GATE_HEAD_MISMATCH
        } else if !pushed {
            pr::REASON_GATE_PUSH_MISSING
        } else if refs_differ(head.base_ref.as_deref(), facts.base_ref.as_deref()) {
            REASON_GATE_BASE_MISMATCH
        } else {
            return self
                .base_check(dev, facts, head.base_ref.as_deref().map(branch_of), values)
                .await;
        };
        Verdict::Block(reason)
    }

    async fn base_check(
        &self,
        dev: &DevInfo,
        facts: &BranchGate,
        base: Option<&str>,
        mut values: HashMap<&'static str, Value>,
    ) -> Verdict {
        let Some(base) = base else {
            return Verdict::Block(REASON_GATE_PROBE_FAILED);
        };
        values.insert("$base", Value::String(base.to_string()));
        match self.run_probe(dev.base_probe.as_ref(), &values).await {
            Err(ProbeError) => Verdict::Block(REASON_GATE_PROBE_FAILED),
            Ok(p) if facts.gate_remote_base.as_deref() == Some(p.sha.as_str()) => Verdict::Go(None),
            Ok(_) => Verdict::Block(REASON_GATE_BASE_STALE),
        }
    }

    async fn run_probe(
        &self,
        spec: Option<&ProbeSpec>,
        values: &HashMap<&str, Value>,
    ) -> Result<Probe, ProbeError> {
        let spec = spec.filter(|s| !s.mcp_tool.is_empty()).ok_or(ProbeError)?;
        let args = probe_args(&spec.args_json, values)?;
        let id = new_ulid();
        let body = mcp_envelope(&id, &spec.mcp_tool, &args);
        let token = self.probe_token(&id, &body).ok_or(ProbeError)?;
        let exec = ExecuteRequest {
            decision_id: id,
            request_id: new_ulid(),
            task_id: self.req.task_id.clone(),
            agent_id: self.req.agent_id.clone(),
            user_id: self.tp.user_id.clone(),
            tool_ref: self.req.tool_ref.clone(),
            arguments: serde_json::to_vec(&args).map_err(|_| ProbeError)?,
            destination: self.req.destination.clone(),
            credential_handle: self.req.credential_handle.clone(),
            execution_token: token,
            method: METHOD.to_string(),
            request_body: body,
        };
        let answer = self
            .d
            .executor
            .execute(exec)
            .await
            .map_err(|_| ProbeError)?;
        read_answer(&answer, spec)
    }

    fn probe_token(&self, jti: &str, body: &[u8]) -> Option<String> {
        let now = token::unix_now();
        let hash = body_hash(body);
        let claims = Claims {
            jti: jti.to_string(),
            iss: TOKEN_ISSUER.to_string(),
            aud: AUDIENCE_EGRESS_PROXY.to_string(),
            sub: self.req.agent_id.clone(),
            uid: self.tp.user_id.clone(),
            tid: self.req.task_id.clone(),
            ah: hash.clone(),
            bh: Some(hash),
            dst: parse_destination(&self.req.destination, METHOD)?,
            cred: self.req.credential_handle.clone(),
            iat: now,
            exp: now + MAX_TOKEN_TTL_SECS,
            n: 1,
            rd: None,
        };
        token::mint(&self.d.keyring.current(), &claims, now)
            .ok()
            .map(|m| m.token)
    }
}
