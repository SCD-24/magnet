//! Loading the destination gate's facts and applying its verdict. Nothing here runs while the mode
//! is off, and in shadow mode nothing but a log line comes out of it.

use guard_proto::guard::v1::{Grant as PbGrant, GrantMode as PbGrantMode, ListGrantsRequest};
use serde_json::json;
use tonic::Status;

use super::convert::{new_ulid, store_err};
use super::propose::Call;
use super::Deps;
use crate::config::GateMode;
use crate::eval::gate::{gated_host, verdict, DestinationFacts};
use crate::eval::{Decision, EvalCtx, Outcome, RiskClass, Stage};
use crate::store;

/// Event noting that the gate failed an action in a run nobody attends.
const EVENT_DESTINATION_REFUSED: &str = "policy.destination_refused";
/// Byte Postgres text cannot hold; such a host matches no row.
const NUL: char = '\0';

/// What the gate needs besides the evaluation context.
#[derive(Debug, Clone, Copy)]
pub struct GateInput<'a> {
    /// Owning user, from the guard's own task lookup.
    pub user_id: &'a str,
    /// Task of the action.
    pub task_id: &'a str,
    /// The agent's grants when a batch already holds them; otherwise they are listed if needed.
    pub grants: Option<&'a [PbGrant]>,
}

/// The tool ids a grant list gives access to; a denied tool gives none, and neither does a row
/// with an empty tool id (it matches no tool, see `pick_grant`).
fn usable_tools(grants: &[PbGrant]) -> Vec<String> {
    let usable = grants
        .iter()
        .filter(|g| g.mode() != PbGrantMode::Deny && !g.tool_id.is_empty());
    usable.map(|g| g.tool_id.clone()).collect()
}

/// The agent's usable tool ids; `None` when the registry cannot say.
async fn agent_tools(d: &Deps, input: &GateInput<'_>, ctx: &EvalCtx<'_>) -> Option<Vec<String>> {
    if let Some(grants) = input.grants {
        return Some(usable_tools(grants));
    }
    let req = ListGrantsRequest {
        user_id: input.user_id.to_string(),
        agent_id: ctx.agent_id.to_string(),
    };
    let listed = d.principals.list_grants(req).await;
    let listed = listed.map_err(|e| {
        tracing::warn!(error = %e, agent_id = ctx.agent_id, "gate grant lookup failed");
    });
    listed.ok().map(|res| usable_tools(&res.grants))
}

/// Whether the agent has no tool that can reach private data. A failed registry lookup is treated
/// as not research-only: the action asks, and nothing is skipped on an unknown.
async fn research_only(d: &Deps, input: &GateInput<'_>, ctx: &EvalCtx<'_>) -> Result<bool, Status> {
    let Some(tools) = agent_tools(d, input, ctx).await else {
        return Ok(false);
    };
    let private = d.store.has_private_data_tool(input.user_id, &tools).await;
    Ok(!private.map_err(|e| store_err(&e))?)
}

pub(super) async fn load_facts(
    d: &Deps,
    input: &GateInput<'_>,
    ctx: &EvalCtx<'_>,
    host: &str,
) -> Result<DestinationFacts, Status> {
    if host.contains(NUL) {
        return Ok(DestinationFacts::default());
    }
    let found = d
        .store
        .destination_facts(input.user_id, ctx.agent_id, input.task_id, host)
        .await;
    let (allowlisted, granted) = found.map_err(|e| store_err(&e))?;
    let research_only = ctx.risk == RiskClass::Read
        && !allowlisted
        && !granted
        && research_only(d, input, ctx).await?;
    Ok(DestinationFacts {
        allowlisted,
        granted,
        research_only,
    })
}

/// Appends the event that tells the user an unattended run failed on a host. Best effort: the
/// refusal stands and is recorded either way.
pub(super) async fn note_refused(
    d: &Deps,
    (user_id, agent_id, task_id): (&str, &str, &str),
    tool_ref: &str,
    host: &str,
) {
    let payload = json!({"tool_ref": tool_ref, "host": host, "stage": "destination_gate"});
    let id = new_ulid();
    let noted = async {
        let mut tx = d.store.begin(user_id).await?;
        let keys = (&*id, user_id, agent_id, task_id);
        store::insert_event(&mut tx, keys, EVENT_DESTINATION_REFUSED, &payload).await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = noted {
        tracing::warn!(error = %e, task_id, "gate refusal not noted");
    }
}

/// [`note_refused`] for a proxy refusal: a retrying client refuses over and over, and the log is
/// append-only, so a task gets one event per host. The lock makes concurrent refusals write one.
/// Best effort, the same.
pub(super) async fn note_refused_once(
    d: &Deps,
    (user_id, agent_id, task_id): (&str, &str, &str),
    tool_ref: &str,
    host: &str,
) {
    let payload = json!({"tool_ref": tool_ref, "host": host, "stage": "destination_gate"});
    let id = new_ulid();
    let noted = async {
        let mut tx = d.store.begin(user_id).await?;
        store::lock_request(&mut tx, &format!("egress_refused:{task_id}:{host}")).await?;
        let event = EVENT_DESTINATION_REFUSED;
        if store::task_has_host_event(&mut tx, task_id, event, host).await? {
            return Ok(());
        }
        let keys = (&*id, user_id, agent_id, task_id);
        store::insert_event(&mut tx, keys, event, &payload).await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = noted {
        tracing::warn!(error = %e, task_id, "gate refusal not noted");
    }
}

fn log_shadow(
    input: &GateInput<'_>,
    ctx: &EvalCtx<'_>,
    host: &str,
    result: &Result<Option<Decision>, Status>,
) {
    let would = match result {
        Ok(Some(d)) => d.reason.as_str(),
        Ok(None) => "pass",
        Err(s) => s.message(),
    };
    tracing::info!(
        agent_id = ctx.agent_id,
        task_id = input.task_id,
        tool_ref = ctx.tool_ref,
        host,
        would,
        "destination gate shadow"
    );
}

/// Applies the gate in `d.gate_mode` to the stage the evaluation reached. Off returns at once.
pub async fn apply_gate(
    d: &Deps,
    input: &GateInput<'_>,
    ctx: &EvalCtx<'_>,
    stage: Stage,
) -> Result<Stage, Status> {
    let host = (d.gate_mode != GateMode::Off).then(|| gated_host(ctx, &stage));
    let Some(host) = host.flatten() else {
        return Ok(stage);
    };
    let result = load_facts(d, input, ctx, &host)
        .await
        .map(|f| verdict(ctx, &f));
    if d.gate_mode == GateMode::Shadow {
        log_shadow(input, ctx, &host, &result);
        return Ok(stage);
    }
    let Some(decision) = result? else {
        return Ok(stage);
    };
    if decision.outcome == Outcome::Block {
        note_refused(
            d,
            (input.user_id, ctx.agent_id, input.task_id),
            ctx.tool_ref,
            &host,
        )
        .await;
    }
    Ok(Stage::Done(decision))
}

/// What the gate would rule on `stage`, with no side effect; `None` when it would not stop it.
pub(super) async fn gate_verdict(
    d: &Deps,
    input: &GateInput<'_>,
    ctx: &EvalCtx<'_>,
    stage: &Stage,
) -> Result<Option<Decision>, Status> {
    let Some(host) = gated_host(ctx, stage) else {
        return Ok(None);
    };
    let facts = load_facts(d, input, ctx, &host).await?;
    Ok(verdict(ctx, &facts))
}

impl Call<'_> {
    /// What the gate needs of this proposal.
    pub(super) fn gate_input(&self) -> GateInput<'_> {
        GateInput {
            user_id: &self.tp.user_id,
            task_id: &self.req.task_id,
            grants: self.pre.and_then(|p| p.grants.as_deref().ok()),
        }
    }

    /// [`apply_gate`] for this proposal.
    pub(super) async fn gated(&self, ctx: &EvalCtx<'_>, stage: Stage) -> Result<Stage, Status> {
        apply_gate(self.d, &self.gate_input(), ctx, stage).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(tool_id: &str, mode: PbGrantMode) -> PbGrant {
        PbGrant {
            tool_id: tool_id.to_string(),
            mode: mode as i32,
            limits_json: b"null".to_vec(),
            actions: vec!["read".to_string()],
            has_actions: true,
        }
    }

    #[test]
    fn usable_tools_skips_empty_tool_ids_and_denied_tools() {
        let grants = [
            grant("", PbGrantMode::Allow),
            grant("files", PbGrantMode::Allow),
            grant("mail", PbGrantMode::Deny),
            grant("calendar", PbGrantMode::Approve),
        ];
        assert_eq!(usable_tools(&grants), vec!["files", "calendar"]);
    }
}
