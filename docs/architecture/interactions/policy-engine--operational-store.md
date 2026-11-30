<!-- generated:start edge:policy-engine→operational-store -->
# Interaction: Policy Guard → Postgres

- **Participants:** `policy-engine` → `operational-store`
- **Transport:** `SQL (sole writer: approval, policy_decision, execution_token; writes policy_rule, except agent-scoped ask/deny tool rules owned by Agent Registry; reads computer.vm_program, SELECT only and RLS-restricted, for the restart_continuation exception; reads runtime.task.source_event_id, the starting event_log.event (type, trust, source, payload attachments) and computer.shared_file (version, sha256, content_type), column-granted, RLS-restricted, read-only in their own transaction, to decide whether a files@1:view is of the user's own paste; reads runtime plan and gate facts only through the policy.dev_branch_gate, policy.dev_agent_gate and policy.dev_any_gate functions; reads and writes policy.pr_approval_setting and policy.pr_block_notice) · event_log: SQL append (tool.outcome for dispatched or blocked tool calls; role-restricted) · owns policy.observed_push (one row per allowed ref update of a gated agent's push); reads the user's live plans through policy.dev_push_plans and dev_plan_hosts · reads the user's added install hosts, whether an agent is attended, and an agent's job minutes cap through policy.dev_registry_hosts, policy.dev_agent_attended and policy.dev_job_minutes_max; policy.dev_branch_gate reports a gate with a clause switched off by a setting as acknowledged`
<!-- generated:end edge:policy-engine→operational-store -->

## Contract

- The guard is the sole writer of `approval`, `policy_rule`, `policy_decision` and `execution_token`.
- The guard resolves the owning user and mode of a task through the `SECURITY DEFINER` function `policy.task_principal` (`db/migrations/0010_guard_enforcement.sql`); it does not read task tables directly.
- `user_id` is never taken from the request.

## Auth

- A dedicated database role for the guard, granted only what the guard needs; `DATABASE_URL` comes from the environment and is never logged.

## Flow

1. Look up the principal with `policy.task_principal(task_id)`.
2. Persist the `policy_decision` (idempotent on `request_id`).
3. On ASK write the `approval`; on ALLOW record the `execution_token` and consume the approval in one transaction.

## Code

- `db/migrations/0010_guard_enforcement.sql` – tables and `policy.task_principal`.
- (planned) `services/policy-guard/src` – database access.
