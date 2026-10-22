<!-- generated:start edge:policy-engine→computer-runtime -->
# Interaction: Policy Guard → Agent VMs

- **Participants:** `policy-engine` → `computer-runtime`
- **Transport:** `Execution Token (planned: Ed25519, issued by Policy Guard, carried by agent-worker; no direct call)`
<!-- generated:end edge:policy-engine→computer-runtime -->

## Contract

There is no direct call from Policy Guard to computer-runtime: Policy Guard only decides, and it never calls the VM. The two meet through the decision record. computer-runtime re-reads the decision by `decision_id` and trusts nothing the caller says (`ExecuteComputerAction` and `ExecuteFileAction` in `proto/computer/v1/computer.proto`). It requires:
- an unexpired ALLOW (TTL `COMPUTER_DECISION_TTL_SECS`, default 60 s);
- a matching user, agent, task, request and `tool_ref`;
- an Action Hash, recomputed from the request, that equals the decision's;
- a decision that was not executed before;
- for `computer@…`, no user-held input lock. The lock is read just before the claim transaction, not inside it, and the VM daemon checks it again when the input arrives.

Refusals are `decision_not_found`, `decision_not_allowed`, `decision_expired`, `decision_mismatch`, `decision_used` and `control_held_by_user`. A refusal at the claim appends `computer.action_refused` with its reason. After a claim, the call appends `computer.action_executed`, or `computer.action_refused` with reason `execution_failed` when the action could not be carried out. Events never carry the arguments. Checks that run before the claim (caller identity, ULID ids, `arguments_not_canonical_json`, `unsupported_action`, `actions_unavailable`, `files_unavailable`) append nothing, and a replay of an executed decision appends nothing.

## Auth

None between the two services. The caller of computer-runtime is agent-worker (SPIFFE `spiffe://magnet.local/agent-worker`; see `agent-worker--computer-runtime.md`). Policy Guard also reads `computer.control_lock` under RLS to block while the user drives.

## Flow

**Today (decision re-check):**
1. agent-worker proposes the action; Policy Guard decides and stores the decision. For `computer@…` it blocks with `control_held_by_user` while the lock is `user` or `handoff_pending`.
2. After an allow, agent-worker calls computer-runtime with the `decision_id`.
3. computer-runtime reads the input lock, then re-checks and claims the decision in one transaction, wakes the VM, and forwards the action to the VM daemon.

**Planned (D1/D1b), not built:** Policy Guard will issue a signed Ed25519 Execution Token stating the agent, the Action Hash, the destination, the credential handle and an expiry. Policy Guard still makes no call: the agent worker carries the token to computer-runtime, which verifies it (D1), and the VM daemon verifies it again on its own, since it needs only the public keys (D1b). Today the decision re-check above is the gate.

## Code

- Policy Guard: `services/policy-guard/src/api/decide.rs`, `src/store/control.rs`, `src/eval/hard.rs`
- computer-runtime: `services/computer-runtime/src/api.rs`, `lifecycle.rs` (claim and perform)
- Design: `docs/architecture/agent-computer.md` §9.
