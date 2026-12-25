<!-- generated:start edge:agent-worker→computer-runtime -->
# Interaction: Agent Execution → Agent VMs

- **Participants:** `agent-worker` → `computer-runtime`
- **Transport:** `gRPC mTLS (ExecuteComputerAction, ExecuteFileAction; a fresh computer action returns size-capped result + content_type, treated as untrusted, except a files view of a source 'paste' reference of the task's own message, viewed exactly as pinned (path, version, sha256) and within the text cap, which is shown unwrapped and untainted as the user's own words; replay returns the redacted summary only)`
<!-- generated:end edge:agent-worker→computer-runtime -->

## Contract

agent-worker is a gRPC client of `computer.v1.Computer` (`proto/computer/v1/computer.proto`). It calls two RPCs for agent actions, both only after Policy Guard returned an ALLOW:
- `ExecuteComputerAction` for `computer@…` tool refs, returning `{status, result, already_executed}`. Nothing from inside the VM comes back: a fresh run returns an empty `result`, and a replay returns the summary computer-runtime recorded, `{status, decision_id, tool_ref}` (`result_summary` in `services/computer-runtime/src/execute.rs`).
- `ExecuteFileAction` for `files@…` tool refs on the agent's own `agents/<agent_id>/` folder, with the same response shape. A fresh run returns the tool's JSON result, which can carry file content written earlier and is untrusted. Expected failures come back as `{"error": code}` in `result` with status `executed`. A replay returns the same recorded summary as above.

A third RPC is not an agent action and has no Guard decision: `EraseUserComputers(user_id)`, for account erasure (`docs/architecture/account-erasure-worker.md`, stage 3). It destroys every VM of that user, shared and isolated, with its files, and answers `{destroyed, remaining}`; `UNAVAILABLE` `cold_tier_unavailable` deletes nothing. Only `/agent-worker` may call it, and only for a user whose erasure request is `running` and past its grace period (`FAILED_PRECONDITION` `erasure_not_running` otherwise; migration 0341). It must run before `registry.purge_agent` for the user's agents: an isolated VM of a purged agent can no longer be claimed (row-level security reads `registry.agent`). The VM step of stage 3 is `eraseUserComputersStage` / `runAgentsStage` in `services/agent-worker/src/computer/erase-user-computers.ts`: it calls until a call answers `remaining = 0`, treats any error or `remaining > 0` as not done, and runs the agents purge only after that. No running erasure worker calls it yet (#171, #1430): the stage function is built and tested, the worker that claims requests and runs the stages is not.

Request fields (of the two action RPCs): `decision_id`, `request_id`, `task_id`, `user_id`, `agent_id`, `tool_ref`, `arguments` (RFC 8785 canonical JSON bytes), `destination`, `credential_handle`, `execution_token` (the token Policy Guard returned with the ALLOW). computer-runtime recomputes the Action Hash from them. Errors propagate unchanged, and the caller decides which are retryable. The VM is placed and woken by computer-runtime, never chosen by the caller. agent-runtime has its own Computer client for calls that are not agent actions (`agent-orchestrator--computer-runtime.md`).

## Auth

mTLS with SPIFFE ids. computer-runtime admits only `/agent-worker` (`spiffe://magnet.local/agent-worker`, `AGENT_WORKER_WORKLOAD` in `services/computer-runtime/src/config.rs`, `check_executor` in `src/api/auth.rs`) on these two RPCs; any other caller gets `PERMISSION_DENIED`. The client refuses a non-`https` URL, because plaintext h2c would skip mTLS, and requires cert, key and CA (`buildTransport`).

## Flow

1. agent-worker proposes the action to Policy Guard and gets an ALLOW with a `decision_id` and an Execution Token.
2. `executeComputerAction` or `executeFileAction` sends the request.
3. computer-runtime first validates the request. These refusals append no audit event: `PERMISSION_DENIED` for any caller but agent-worker; `INVALID_ARGUMENT` for an id that is not a ULID, `arguments_not_canonical_json` or `unsupported_action`; `UNAVAILABLE` with `files_unavailable` (no shared-file store) or `actions_unavailable` (no action store).
4. It verifies the Execution Token: `UNAVAILABLE` `token_keys_unavailable` when it holds no keys, `FAILED_PRECONDITION` with `token_missing`, `token_invalid` or `token_mismatch` otherwise. These token refusals append no audit event. For computer actions it reads the input lock. It then claims the decision in one transaction (the decision exists for the user, is not superseded, the token is not expired, not executed before); a user-held lock from that earlier read also refuses. These refusals are `FAILED_PRECONDITION` with `decision_not_found`, `decision_expired`, `decision_used` or `control_held_by_user`, and each appends `computer.action_refused`.
5. For computer actions it wakes the VM and desktop and forwards the input to the VM daemon. File actions on the agent's home folder (`~/` paths) also go to the VM daemon. The other file actions work on the shared folder store, with no VM. Failures after the claim include `FAILED_PRECONDITION` `vm_not_running`, `INVALID_ARGUMENT` `input_rejected`, and `FAILED_PRECONDITION` `control_held_by_user` when the VM daemon's own lock check refuses. The decision stays consumed. The call appends `computer.action_executed` on success (for file actions also on an expected `{"error": code}` failure), otherwise `computer.action_refused` with reason `execution_failed`.
6. A replay of an executed decision answers `already_executed = true` with the recorded summary and appends nothing.

**Token, then claim.** The Execution Token carries the authorisation (ids, `tool_ref`, Action Hash and expiry). The claim only checks that the decision exists for the user, was not superseded and was not executed before. For actions sent to the VM, the VM daemon verifies the token once more on its own, since it needs only the public keys. File actions on the shared folder never reach the daemon, so only computer-runtime checks their token. See `policy-engine--computer-runtime.md`.

## Code

- agent-worker: `services/agent-worker/src/computer/client.ts` (`createComputerClient`, `isComputerTool`, `isFilesTool`)
- computer-runtime: `services/computer-runtime/src/api/auth.rs` (`check_executor`), `services/computer-runtime/src/api/execute.rs` (`verify_token`), `services/computer-runtime/src/lifecycle/action.rs` (`execute_action`), `services/computer-runtime/src/files.rs`
- Design: `docs/architecture/agent-computer.md` §9.
