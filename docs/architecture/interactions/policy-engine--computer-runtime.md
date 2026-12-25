<!-- generated:start edge:policy-engine→computer-runtime -->
# Interaction: Policy Guard → Agent VMs

- **Participants:** `policy-engine` → `computer-runtime`
- **Transport:** `Execution Token (Ed25519, issued by Policy Guard, carried by agent-worker, verified by computer-runtime and again by the VM daemon) · gRPC mTLS PublishKeys (public key distribution, COMPUTER_KEYS_URL)`
<!-- generated:end edge:policy-engine→computer-runtime -->

## Contract

Policy Guard only decides: it never asks computer-runtime to run an action, and it never calls the VM. The two meet in three places.

**Key distribution.** Policy Guard pushes its public signing keys to computer-runtime with `PublishKeys` (`proto/guard/v1/key_distribution.proto`), every 60 s and with a backoff after a failure. The target is `COMPUTER_KEYS_URL`. When it is unset, computer-runtime gets no keys and refuses computer and file actions with `UNAVAILABLE` `token_keys_unavailable`. computer-runtime passes the keys on to each VM daemon.

**Execution Token.** With an ALLOW for an action that computer-runtime executes, Policy Guard returns a signed Ed25519 token (`services/policy-guard/src/api/action_token.rs`). It states the agent, user, task, request, decision, `tool_ref`, Action Hash and expiry (audience `agent-computer`, at most 300 s). The Action Hash covers the arguments, the destination and the credential handle. agent-worker carries the token. computer-runtime verifies it before anything else about the decision; refusals are `token_missing`, `token_invalid` and `token_mismatch`, and an expired token is refused as `decision_expired`. The VM daemon verifies the token again for `AgentInput` and accepts each decision once.

**Decision record.** The token does not replace this check. computer-runtime re-reads the decision by `decision_id` and trusts nothing the caller says (`ExecuteComputerAction` and `ExecuteFileAction` in `proto/computer/v1/computer.proto`). It requires:
- an unexpired ALLOW (TTL `COMPUTER_DECISION_TTL_SECS`, default 60 s);
- a matching user, agent, task, request and `tool_ref`;
- an Action Hash, recomputed from the request, that equals the decision's;
- a decision that was not executed before;
- for `computer@…`, no user-held input lock. The lock is read just before the claim transaction, not inside it, and the VM daemon checks it again when the input arrives.

Refusals are `decision_not_found`, `decision_not_allowed`, `decision_expired`, `decision_mismatch`, `decision_used` and `control_held_by_user`. A refusal at the claim appends `computer.action_refused` with its reason. After a claim, the call appends `computer.action_executed`, or `computer.action_refused` with reason `execution_failed` when the action could not be carried out. Events never carry the arguments. Checks that run before the claim (caller identity, ULID ids, `arguments_not_canonical_json`, `unsupported_action`, `actions_unavailable`, `files_unavailable`) append nothing, and a replay of an executed decision appends nothing.

## Auth

mTLS on `PublishKeys`: computer-runtime admits only Policy Guard's workload id as the publisher. For actions, the caller of computer-runtime is agent-worker (SPIFFE `spiffe://magnet.local/agent-worker`; see `agent-worker--computer-runtime.md`). Policy Guard also reads `computer.control_lock` under RLS to block while the user drives.

## Flow

1. agent-worker proposes the action; Policy Guard decides, stores the decision and, on an allow, signs the Execution Token. For `computer@…` it blocks with `control_held_by_user` while the lock is `user` or `handoff_pending`.
2. After an allow, agent-worker calls computer-runtime with the `decision_id` and the token.
3. computer-runtime verifies the token, reads the input lock, then re-checks and claims the decision in one transaction, wakes the VM, and forwards the action with the token to the VM daemon.
4. The VM daemon verifies the token on its own with the public keys, then acts.

## Code

- Policy Guard: `services/policy-guard/src/api/decide.rs`, `src/api/action_token.rs`, `src/token/push.rs`, `src/store/control.rs`, `src/eval/hard.rs`
- Token: `crates/exec-token/src/action.rs` (claims), `crates/token-verify/src/` (verification and key state, shared by computer-runtime and the VM daemon)
- computer-runtime: `services/computer-runtime/src/api/execute.rs` (`verify_token`), `services/computer-runtime/src/lifecycle/` (claim and perform)
- VM daemon: `services/vm-daemon/src/token.rs`, `services/vm-daemon/src/keys.rs`
- Design: `docs/architecture/agent-computer.md` §9.
