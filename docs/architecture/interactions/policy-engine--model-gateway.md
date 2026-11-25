<!-- generated:start edge:policy-engine→model-gateway -->
# Interaction: Policy Guard → Model & Memory Services

- **Participants:** `policy-engine` → `model-gateway`
- **Transport:** `gRPC (intent judge, dedicated quota; guard fails closed)`
<!-- generated:end edge:policy-engine→model-gateway -->

## Contract

Service `guard.v1.IntentJudge` (`proto/guard/v1/intent_judge.proto`), hosted by model-gateway (gRPC port 4102):

```proto
rpc Judge(JudgeRequest) returns (JudgeResponse);
```

- Request: action summary fields, `destination`, **untrusted** `justification` and `taint`, plus `task_goal` and `task_goal_trusted`.
  - `task_goal` is the task's goal from `policy.task_principal` (truncated to 2000 bytes at a char boundary; empty when unknown).
  - `task_goal_trusted` is true when the task was started by a user (hop 0), or by a routine whose prompt the user wrote (`runtime.task.goal_author = 'user'`, copied from `scheduling.routine.prompt_author` at the fire, 0226); false for a task woken by an agent message (hop > 0), for the task of a routine an agent created or edited, and for a routine task with no recorded author (#897). An untrusted goal is shown to the judge only as a claimed goal inside an untrusted-data block, never as intent.
- Response: `verdict` (ALLOW | ASK | BLOCK) and `reason` (≤ 200 chars).
- The verdict can only tighten a decision; the justification is never authority. Taint can never make the verdict more permissive.
- ALLOW is returned only for an explicit, parseable allow from the model; anything else is ASK (`judge_unparseable`).
- Neither side logs request text; only status codes are logged.

## Auth

- mTLS; the only permitted caller is `spiffe://magnet.local/policy-guard` (`MODEL_GATEWAY_CALLERS.judge`, checked before any other work). Others get `PermissionDenied` `caller_not_allowed`.
- Plaintext `INTENT_JUDGE_URL` is allowed for non-production; policy-guard logs the `intent_judge_plaintext` warning once at startup.

## Capacity and deadline

- model-gateway serves the judge from its own pool, `INTENT_JUDGE_MAX_CONCURRENCY` (default 8), separate from `Generate`. A full pool fails immediately with `ResourceExhausted`.
- policy-guard applies a per-request deadline, `INTENT_JUDGE_TIMEOUT_MS` (default 5000), sent as the gRPC timeout and also enforced client side.
- The judge uses the user's own connected model credentials (cheap/triage class) with failover; none connected → `FailedPrecondition` `no_model_connected`.

## Flow

1. For actions that need an intent check (the `intent_judge` stage) the guard calls `Judge`.
2. ALLOW leaves the decision unchanged; ASK/BLOCK tighten it.
3. Fail closed: any error, `UNSPECIFIED` verdict, timeout, connection or TLS failure, or one of `Unimplemented`, `PermissionDenied`, `FailedPrecondition`, `ResourceExhausted`, `Unavailable` → ASK (an approval is created).
4. Decisions that do not need a judge (always_ask, hard_rule, user_rule, mode) never call it.

## Code

- `proto/guard/v1/intent_judge.proto` – service and messages.
- `services/policy-guard/src/clients/grpc.rs`, `src/api/decide.rs` – caller, deadline and `task_goal` fill.
- `services/model-gateway/src/intent-judge.ts` – `IntentJudge` server implementation.
- `db/migrations/0043_task_principal_goal.sql` – `policy.task_principal` returns goal, hop and origin.
