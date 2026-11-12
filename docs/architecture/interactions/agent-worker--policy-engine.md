<!-- generated:start edge:agent-worker→policy-engine -->
# Interaction: Agent Execution → Policy Guard

- **Participants:** `agent-worker` → `policy-engine`
- **Transport:** `gRPC / protobuf (action request, gate mode read; TS→Rust trust boundary)`
<!-- generated:end edge:agent-worker→policy-engine -->

## Contract

Service `guard.v1.PolicyGuard`:

```proto
rpc ProposeAction(ActionRequest) returns (ActionOutcome);
```

### ActionRequest

| Field | Type | Notes |
|---|---|---|
| `request_id` | string (ULID) | Equal to the Temporal activity id; idempotency key. |
| `task_id` | string | Task the action belongs to. |
| `agent_id` | string | Must match the agent id in the caller's SPIFFE ID. |
| `definition_version` | string | Must match the task's pinned definition version. |
| `kind` | enum | TOOL_CALL, DELEGATE, MESSAGE, REQUEST_REVIEW, HANDOFF, BROADCAST, AGENT_REQUEST, SPAWN_SUBAGENT. |
| `tool_ref` | string | Tool being invoked. |
| `arguments` | bytes | RFC 8785 (JCS) canonical JSON. |
| `destination` | string | Target of the action. |
| `credential_handle` | string | Opaque handle, never a secret. |
| `taint` | repeated label | **Untrusted**; can only tighten a decision. |
| `justification` | string | **Untrusted**; model-written, never authority. |

### ActionOutcome

| Field | Notes |
|---|---|
| `decision_id` | Persisted policy_decision id. |
| `outcome` | ALLOW, ASK, BLOCK, DENY (linked approval was denied) or EXPIRED (linked approval expired; re-propose with a new `request_id`). |
| `stage` | Stage that produced the outcome. |
| `reason` | Reason for the outcome. |
| `approval_id` | Set when the outcome is ASK. |
| `result` | bytes, tagged **untrusted**. |

### Invariants

- The guard recomputes the Action Hash = SHA-256 over JCS of {user_id, agent_id, task_id, kind, tool_ref, arguments, destination, credential_handle}; a caller-supplied hash is never trusted.
- `user_id` and mode come from the guard's own lookup of `task_id`, never from the request.
- A repeat of a `request_id` returns its recorded outcome; the same `request_id` with a different recomputed hash is rejected. One exception: on a repeat of a recorded ASK the guard checks the linked approval's current state instead of replaying ASK. If the approval is now approved, the guard recomputes the Action Hash from the re-sent request itself (a caller-supplied hash is never used) and compares it with the hash stored on the approval. If they match, the guard re-evaluates deny rules, approval expiry, spend limit and agent mode as they stand now; the approval satisfies only the ask and always-ask checks, and every deny still applies (a rule added or an agent revoked after approval blocks the action). If those pass, consuming the single-use approval, recording ALLOW and forwarding the action happen in one transaction, so two concurrent re-sends cannot both execute. Pending returns ASK; denied returns DENY; expired returns EXPIRED and the agent must re-propose with a new `request_id` (a new approval card). A recorded ALLOW is never executed twice: later retries get the recorded ALLOW back and the guard dedupes before forwarding to any executor.
- Taint only tightens a decision (ALLOW → ASK → BLOCK).
- If the guard is unavailable the Temporal activity retries with the same `request_id`; there is never a direct fallback to an executor.
- Changes within `guard.v1` are additive only; breaking changes need `guard.v2`.

## Auth

- mTLS with a per-agent SVID `spiffe://<td>/agent/<agent_id>` issued via Workload Identity.
- Agent identity is taken from the SVID; a mismatched `agent_id` is rejected.
- Ephemeral workers get a parent-derived SVID carrying a subset of the parent's grants, never more.

## Flow

1. The activity (activity id = `request_id`) builds the request, JCS-encodes `arguments`, and calls `ProposeAction` over mTLS.
2. The guard checks the SVID against `agent_id` and checks `definition_version`.
3. The guard looks up `user_id` and mode from `task_id`.
4. The guard recomputes the Action Hash and performs the idempotency check.
5. The guard evaluates grants, rules and risk class (taint only tightens) and persists the policy_decision.
6. Outcome:
   - ALLOW: mint an Execution Token (see [policy-engine--egress-proxy.md](policy-engine--egress-proxy.md)), dispatch to the executor, and return the result tagged untrusted. DELEGATE/HANDOFF instead start a workflow (see [policy-engine--identity-provider.md](policy-engine--identity-provider.md)).
   - ASK: the guard writes the approval and returns `approval_id`; the workflow waits (see [platform-api--policy-engine.md](platform-api--policy-engine.md)). After approval the worker re-submits the identical request with the same `request_id` and the guard applies the exception above: it recomputes the hash, re-checks deny rules, expiry, spend limit and mode, then atomically consumes the approval, records ALLOW and forwards the action. A denied approval returns DENY and an expired one returns EXPIRED; nothing is executed in either case.
   - BLOCK: return stage and reason; nothing is executed.
7. If the guard is unreachable the activity fails and Temporal retries; there is no fallback.

## Code

- `proto/guard/v1/policy_guard.proto` – PolicyGuard service, ActionRequest, ActionOutcome, ActionKind.
- (planned) `packages/agent-worker/src/guard/client.ts` – worker client (JCS, request_id = activity id).
- (planned, propose-action plan) `services/policy-guard/src/{api/propose.rs,eval/,token/}` – ProposeAction handler.
