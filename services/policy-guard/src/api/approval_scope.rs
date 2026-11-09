//! `DecideApproval` with run scope: the approval is recorded together with a grant that lets this
//! one agent reach the action's host for the rest of the run. Enforce mode only: outside it the
//! gate has no effect, and a grant would change what the egress proxy answers.

use guard_proto::guard::v1::ApprovalScope;
use serde_json::{json, Value};
use service_kit::host::normalize_host;
use tonic::Status;

use super::approval::{append_decided, reconcile, Actor};
use super::convert::{new_ulid, store_err};
use super::egress_key::{egress_key, split_key};
use super::Deps;
use crate::config::{
    GateMode, EGRESS_ACTION_KIND, EGRESS_DESTINATION_PREFIX, EGRESS_TOOL_REF, RUN_GRANT_TTL_SECS,
};
use crate::eval::parse_destination;
use crate::store::{self, ApprovalDetail, NewRunGrant, Store};

/// The only risk classes a run grant may come from: later uses see no step-up, so anything that
/// needs one, or that this guard cannot name, gets no grant.
const RUN_SCOPE_RISKS: [&str; 2] = ["read", "write_reversible"];
/// Event noting that a decision created a run grant.
pub(super) const EVENT_RUN_GRANTED: &str = "policy.run_granted";

fn failed(reason: &'static str) -> Status {
    Status::failed_precondition(reason)
}

/// Whether a request's scope reaches the run. An unset scope means once.
pub(super) fn is_run_scope(scope: i32) -> Result<bool, Status> {
    match ApprovalScope::try_from(scope) {
        Ok(ApprovalScope::Run) => Ok(true),
        Ok(ApprovalScope::Unspecified | ApprovalScope::Once) => Ok(false),
        Err(_) => Err(Status::invalid_argument("unknown_scope")),
    }
}

/// Whether `action` is a card the egress proxy raised. Only the Guard writes this kind and tool ref.
fn is_egress_card(action: &Value) -> bool {
    let field = |name: &str| action.get(name).and_then(Value::as_str);
    field("kind") == Some(EGRESS_ACTION_KIND) && field("tool_ref") == Some(EGRESS_TOOL_REF)
}

/// Whether approving `ap` writes a run grant whatever its scope: a CONNECT has no action to bind
/// "once" to, so a grant is the only thing that lets the retry through. Outside enforce the gate
/// has no effect, and a grant would change what the egress proxy answers.
pub(super) fn card_needs_grant(d: &Deps, ap: &ApprovalDetail) -> bool {
    d.gate_mode == GateMode::Enforce && is_egress_card(&ap.action)
}

/// The run a card names. The action hash binds it, and its task may have moved to a later run.
fn card_run(action: &Value) -> Option<String> {
    let run = action.get("arguments")?.get("run_id")?.as_str()?;
    Some(run.to_string())
}

/// The run a grant from `ap` covers: the one a card names, otherwise the run of its task.
async fn grant_run(d: &Deps, ap: &ApprovalDetail) -> Result<String, Status> {
    let run = if is_egress_card(&ap.action) {
        card_run(&ap.action)
    } else {
        let run = d.store.task_run(&ap.task_id).await;
        run.map_err(|e| store_err(&e))?
    };
    run.ok_or_else(|| failed("run_scope_needs_run"))
}

/// The normalized host an approved action reaches: of a tool call's URL, or the egress key of a
/// raised egress card (`host:port` for a non-web port). Agent messages and `internal:*`
/// destinations have none.
fn action_host(action: &Value) -> Option<String> {
    let dest = action.get("destination")?.as_str()?;
    match dest.strip_prefix(EGRESS_DESTINATION_PREFIX) {
        Some(key) => {
            let (host, port) = split_key(key);
            Some(egress_key(&normalize_host(host), port))
        }
        None => Some(normalize_host(&parse_destination(dest, "GET")?.host)),
    }
}

/// The grant a run-scoped approval of `ap` writes, or why it cannot have one.
async fn run_grant(d: &Deps, actor: &Actor, ap: &ApprovalDetail) -> Result<NewRunGrant, Status> {
    if d.gate_mode != GateMode::Enforce {
        return Err(failed("run_scope_not_enforcing"));
    }
    if !RUN_SCOPE_RISKS.contains(&ap.risk_class.as_str()) {
        return Err(failed("run_scope_high_risk"));
    }
    let host = action_host(&ap.action).ok_or_else(|| failed("run_scope_needs_host"))?;
    let exact = d.store.is_egress_key(&host).await;
    if !exact.map_err(|e| store_err(&e))? {
        return Err(failed("host_not_exact"));
    }
    Ok(NewRunGrant {
        user_id: actor.user_id.clone(),
        agent_id: ap.agent_id.clone(),
        run_id: grant_run(d, ap).await?,
        host: Some(host),
        tool_class: None,
        ttl_secs: RUN_GRANT_TTL_SECS,
    })
}

async fn insert_grant(
    tx: &mut store::Tx,
    ap: &ApprovalDetail,
    grant: &NewRunGrant,
) -> Result<(), sqlx::Error> {
    Store::insert_run_grant_in(tx, grant).await?;
    let payload = json!({
        "approval_id": ap.id, "host": grant.host, "run_id": grant.run_id,
        "ttl_secs": grant.ttl_secs,
    });
    let id = new_ulid();
    let ids = (&*id, &*grant.user_id, &*grant.agent_id, &*ap.task_id);
    store::insert_event(tx, ids, EVENT_RUN_GRANTED, &payload).await
}

/// Records the approval (when `needs` it) and its grant in one transaction, so neither exists
/// without the other. A repeat of the same decision writes the grant again, which extends it.
pub(super) async fn settle_for_run(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    needs: bool,
) -> Result<(), Status> {
    let grant = run_grant(d, actor, ap).await?;
    let begin = || d.store.begin(&actor.user_id);
    let mut tx = begin().await.map_err(|e| store_err(&e))?;
    if needs {
        let won = store::decide_approval(&mut tx, &ap.id, true, &actor.user_id).await;
        if won.map_err(|e| store_err(&e))? {
            let appended = append_decided(&mut tx, actor, ap, true, None).await;
            appended.map_err(|e| store_err(&e))?;
        } else {
            drop(tx);
            reconcile(d, actor, ap, true).await?;
            tx = begin().await.map_err(|e| store_err(&e))?;
        }
    }
    let inserted = insert_grant(&mut tx, ap, &grant).await;
    inserted.map_err(|e| store_err(&e))?;
    tx.commit().await.map_err(|e| store_err(&e))
}

/// Records a channel's approve of a card with its grant, in one transaction. Losing the race to
/// settle it is `approval_not_pending`, as for any channel decision.
pub(super) async fn settle_card_from_channel(
    d: &Deps,
    actor: &Actor,
    ap: &ApprovalDetail,
    via: &str,
) -> Result<(), Status> {
    let grant = run_grant(d, actor, ap).await?;
    let settled = async {
        let mut tx = d.store.begin(&actor.user_id).await?;
        if !store::decide_approval(&mut tx, &ap.id, true, &actor.user_id).await? {
            return Ok(false);
        }
        append_decided(&mut tx, actor, ap, true, Some(via)).await?;
        insert_grant(&mut tx, ap, &grant).await?;
        tx.commit().await.map(|()| true)
    };
    let won = settled.await.map_err(|e: sqlx::Error| store_err(&e))?;
    if won {
        Ok(())
    } else {
        Err(failed("approval_not_pending"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_guards_own_card_shape_is_a_card_and_its_run_comes_from_its_arguments() {
        let card = json!({
            "kind": "EGRESS", "tool_ref": "magnet.egress",
            "arguments": {"host": "a.example.com", "run_id": "R"},
        });
        assert!(is_egress_card(&card));
        assert_eq!(card_run(&card).as_deref(), Some("R"));
        for action in [
            json!({"kind": "TOOL_CALL", "tool_ref": "magnet.egress"}),
            json!({"kind": "EGRESS", "tool_ref": "mail@1:send"}),
            json!({"tool_ref": "magnet.egress"}),
            json!({}),
        ] {
            assert!(!is_egress_card(&action), "{action}");
        }
        assert_eq!(card_run(&json!({"arguments": {}})), None);
    }

    #[test]
    fn a_missing_scope_means_once_and_an_unknown_one_is_refused() {
        assert!(!is_run_scope(ApprovalScope::Unspecified as i32).unwrap());
        assert!(!is_run_scope(ApprovalScope::Once as i32).unwrap());
        assert!(is_run_scope(ApprovalScope::Run as i32).unwrap());
        let err = is_run_scope(99).unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[test]
    fn hosts_come_from_a_url_or_an_egress_card_and_nothing_else() {
        for (dest, want) in [
            ("https://API.example.com./v1", Some("api.example.com")),
            ("egress:api.example.com", Some("api.example.com")),
            ("egress:git.example.com:22", Some("git.example.com:22")),
            ("egress:Git.Example.com.:22", Some("git.example.com:22")),
            ("egress:[::1]:22", Some("[::1]:22")),
            ("egress:fe80::22", Some("fe80::22")),
            ("https://git.example.com:8443/x", Some("git.example.com")),
            ("internal:files", None),
            ("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV", None),
        ] {
            let action = json!({"destination": dest});
            assert_eq!(action_host(&action).as_deref(), want, "{dest}");
        }
        assert_eq!(action_host(&json!({})), None);
    }
}
