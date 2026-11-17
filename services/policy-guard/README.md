# policy-guard

The Policy Guard is the sole authority for agent actions and approvals: it evaluates proposed actions, persists decisions, mints Execution Tokens, and records approval decisions and standing rules (sole writer of `policy.approval` and `policy.policy_rule`).

It serves `/healthz` (default port 4200) and the mTLS `guard.v1.PolicyGuard` gRPC server (default port 4201).

## RPCs

| RPC                                                                                                                                 | Caller (SVID)             | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ProposeAction`                                                                                                                     | `/agent/<id>`             | Evaluates one action; ASK creates an approval and `approval.requested`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ProposeActions`                                                                                                                    | `/agent/<id>`             | Batch form of `ProposeAction`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DecideApproval`                                                                                                                    | `/platform-api` only      | Validates the user's OIDC token itself (JWKS), checks the echoed action hash, expiry and step-up (`write_irreversible`/`spend` need the step-up `acr` and a fresh `auth_time`), records the decision idempotently, appends `approval.decided` and signals the task workflow `approvalResolved` over Temporal gRPC. A repeat of the same decision succeeds and re-signals.                                                                                                                                                                                                                                                                                                                                                                        |
| `GetGateSwitches`, `SetSkipAll`, `SetAgentOverride`, `SetAgentSkipAll`                                                              | `/platform-api` only      | The user's gate switches. `GetGateSwitches` also says the Guard's `gate_mode` and lists the agents with a skip-all. The per-agent override lifts only the destination gate. In enforce the per-user skip-all, and the per-agent switch (`SetAgentSkipAll`, step-up to turn on, the user's own agent only) for that agent's actions, count each tool call, message and delegation as approved: no ask is raised and no approval card is opened, and an ALLOW that only the switch let through carries its reason (`skip_all_lifted`, else `agent_skip_all_lifted`). Blocks stay: deny rules, hard rules (a spend cap exceeded, a denied grant, `control_held_by_user`, `unattended_high_risk`), paused tools, proactive mode and the judge block. |
| `GetGateMode`                                                                                                                       | `/agent/<id>`             | The Guard's `gate_mode`, for the worker's taint sources. No user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ListDestinationAllow`, `AddDestinationAllow`, `RemoveDestinationAllow`                                                             | `/platform-api` only      | The user's allowlist: exact hosts through the shared normalizer, for one owned agent or all. One event per change. Remove revokes: it deletes every source's row for that host in that scope, and its event lists the sources removed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ListDestinationBundles`, `AddDestinationBundle`, `EditDestinationBundle`, `RemoveDestinationBundle`, `SetDestinationBundleAllowed` | `/platform-api` only      | The user's bundles. A bundle takes effect through allowlist rows with source `bundle:<id>`; off and remove take back only those. Each source holds its own row, so turning a bundle off leaves a host another allowed bundle or a hand-added entry holds. A host removed from the allowlist stays removed when an allowed bundle is edited; turning the bundle off and on writes it again. None is shipped.                                                                                                                                                                                                                                                                                                                                      |
| `GrantRunDestinations`                                                                                                              | `/platform-api` only      | The pre-flight: run grants for exact hosts, for the agent and run of one of the user's live tasks. Enforce only. A high-risk action never uses a grant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ConvertApprovalToRule`                                                                                                             | `/platform-api` only      | Turns an approved action into a standing `allow` rule; never for always-ask actions. Idempotent per approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `IntrospectMcpServer`                                                                                                               | `/tool-mcp-registry` only | Lists one page of a registered MCP server's tools. See "MCP introspection".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Stable `FailedPrecondition` messages: `approval_expired`, `already_decided`, `action_hash_mismatch`, `step_up_required`, `not_approved`, `not_convertible`. `Unauthenticated` = bad token, `PermissionDenied` = disallowed caller or unknown user, `NotFound` = approval not visible to the user.

## Environment

Required: `DATABASE_URL`, `PRINCIPALS_URL`, `TOOL_RISK_URL`, `EXECUTOR_URL`, `INTENT_JUDGE_URL`, `EGRESS_KEYS_URL`, `GUARD_SIGNING_KEY_DIR`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `USER_DIRECTORY_URL`, `TEMPORAL_ADDRESS` (`host:port`, e.g. `localhost:7233`), `TEMPORAL_NAMESPACE`, plus the `GUARD_TLS_*` mTLS material.

Optional: `OIDC_JWKS_URL` (override; by default the JWKS is discovered from `${OIDC_ISSUER}/.well-known/openid-configuration`), `STEP_UP_ACR` (default `stepup`, the Keycloak LoA 2 acr in `infra/keycloak/magnet-realm.json`), `STEP_UP_MAX_AGE_SECS` (default `300`), `INTENT_JUDGE_TIMEOUT_MS` (default `5000`; per-request judge deadline, a miss answers ASK), `COMPUTER_KEYS_URL` (Computer Runtime gRPC `KeyDistribution` URL, e.g. `https://computer-runtime:4241`; unset or empty means no keys are pushed there, so computer and file actions are refused), `COMPUTER_DECISION_TTL_SECS` (default `60`, at most `300`), `SUB_AGENT_MAX_CONCURRENT` (default `20`), `SUB_AGENT_MAX_DEPTH` (default `2`), `SUB_AGENT_MAX_TOTAL` (default `50`) (each a positive integer, empty means the default; see Sub-agents), `GATE_MODE` (`off`, `shadow` or `enforce`; unset is off), `EGRESS_VM_GATE_MODE` (same three values; unset is off, and only `enforce` keeps a tainted computer write exempt from the taint ask), `PORT`, `GRPC_PORT`, `LOG_LEVEL`.

Key-set root key: `GUARD_KEYSET_ROOT_KEY_DIR` (optional) is a directory holding `root.pem`, a PKCS#8 Ed25519 private key with mode `0600` (group/other access stops startup). It is a separate secret from `GUARD_SIGNING_KEY_DIR`. The guard signs every key set it pushes with it (`signed_key_set`, audience `vm-daemon-keys`, valid for one hour, re-signed on every push), so VM daemons trust the set even though Computer Runtime relays it. When unset, the guard warns once at startup and pushes unsigned key sets, which VM daemons refuse. The VM image's `KEYSET_ROOT_PUBKEY` build arg is the raw public key in hex:

```sh
openssl pkey -in root.pem -pubout -outform DER | tail -c 32 | od -An -tx1 -v | tr -d ' \n'
```

Rotating the root key needs a new VM image.

User tokens, private keys and signed key sets are never logged.

## MCP introspection

`IntrospectMcpServer{user_id, url, credential_handle, cursor}` returns `{tools_json, next_cursor}` for the remote MCP server at `url`. `tools_json` is the server's tools array as untrusted JSON text.

- Caller: `/tool-mcp-registry` only. Any other caller gets `PermissionDenied` (`caller_not_allowed`).
- The Guard builds the canonical `tools/list` JSON-RPC body (`params.cursor` only when a cursor is given) and signs a 60 s `POST` Execution Token for `url` with `bh` over exactly that body and `credential_handle` as the credential handle. It sends the body as `ExecuteRequest.request_body` to the Connector Runner under tool ref `mcp_introspect@1:list`, with an all-zero agent id and task id. The runner holds no secret; the Egress Proxy injects the credential. The runner's JSON result must be an object with a `tools` array and an optional `nextCursor` string; anything else is `Internal` (`introspect_result_invalid`).
- Paging: pass the previous response's `next_cursor` back as `cursor`; it is opaque to the caller (it carries the page number and the server's cursor). An empty `next_cursor` is the last page. One chain fetches at most 10 pages; a cursor past that, or a 10th page that still has a next cursor, fails with `FailedPrecondition` (`introspection_page_limit`). A malformed cursor is `InvalidArgument` (`invalid_cursor`).
- No `policy.decision` row and no event: the call is logged only (page number and result size), never the body, token, credential or `url`.

## Registry preconditions

When the tool registry answers a lookup with `FailedPrecondition` `tool_paused` (the tool has only paused versions) or `connection_needs_reconnect` (the tool's connection needs a reconnect), the action is blocked with that message as the reason and nothing is dispatched. This holds for a single `ProposeAction` and for each item of a `ProposeActions` batch.

## Tool outcomes

After a dispatched or blocked tool call, the Guard appends a `tool.outcome` event in its own transaction, separate from the decision's. It is best effort: it runs after the reply is composed, and a failure is only logged. The payload holds the call's shape (argument key names only), never argument values.

## Worker-executed tools

The agent worker executes the routines, skills, rooms, secrets and plan tools itself after an ALLOW. For these the Guard decides and records, returns an empty result, mints no Execution Token and dispatches nothing. The plan tool is matched by its exact refs: the 14 `plan@1:<action>` actions (`create`, `show`, `update`, `task`, `verify`, `review`, `record_review`, `finding`, `map`, `checks`, `ship`, `state`, `note`, `decision`) on `internal:plan`. Another version, another action or another destination is `destination_invalid`. A read (`plan_read`) and a reversible write (`plan_write`) of an accepted plan action skip the judge.

## Taint in enforce

In enforce the Guard grows the task's taint itself. When it ALLOWs a tool call whose result carries outside content, it adds that call's label to `runtime.task.inherited_taint` in the same transaction as the decision, through `policy.taint_task`. The worker-reported taint is still unioned in as an extra input. Off and shadow write nothing, except for an MCP tool: its label is written in every gate mode, and no approved host lifts its ask, which uses the reason `tainted_connector_input` (a skip-all counts the call approved, so it does not ask). The column only grows: a trigger rejects any UPDATE that drops a label, from every role. The only label is `web`. These calls write it:

| Call                                                                                    | Label written |
| --------------------------------------------------------------------------------------- | ------------- |
| `web_fetch@*`, `web_search@*`                                                           | `web`         |
| A read-risk connector call (not run by the runtime or the worker)                       | `web`         |
| `computer@*`, any action                                                                | `web`         |
| `files@1:view`                                                                          | `web`         |
| `files@1:read`, `grep`, `glob`, `edit` or `list` with a `/`-prefixed `path` or `prefix` | `web`         |
| `rooms@1:read`                                                                          | `web`         |
| `plan@1:show`, and `plan@1:map` with `op` `read`                                        | `web`         |

A bare relative files path, such as `notes/a.txt`, is the agent's own folder and writes nothing. The Guard decides the label before the call runs, so it labels every plan show and map read, as it does `rooms@1:read`. Agent-runtime copies the sender task's stored taint to the recipient, to delegated child tasks and to sub-agent tasks.

Known gaps:

1. A label written by one item of a `ProposeActions` batch is not seen by the other items of that batch. They see it from the task's next proposal or batch on.
2. The taint of a delegate's returned result is not covered by the ALLOW write.
3. The write follows the ALLOW of the call, not the result bytes, so a fetch that errors still taints the task.
4. A PDF read with a bare relative path is tainted by the worker but not labelled by the Guard, which cannot see the file type.

With `GATE_MODE=enforce` taint is not part of the judge's input and a tainted agent hand-off (message, delegation or sub-agent spawn) is allowed with reason `handoff_taint_lifted`, in unattended runs too. A judge ASK on `files@1:write` that taint caused no longer applies: that write has no host, so the destination gate skips it, and it is exempt from the taint ASK. A reversible write on `internal:files`, `internal:secrets`, `internal:skills` or `internal:plan` (the agent's own plan store) is exempt from the taint ASK in every gate mode; an irreversible or spend action on these destinations still asks. A tainted reversible write on `internal:computer` (including `computer@1:exec`) stays allowed only when this process's `GATE_MODE` and `EGRESS_VM_GATE_MODE` are both `enforce` and the Guard holds a fresh `enforce` report from the proxy. The egress proxy sends `ReportEgressGateMode` with its own VM gate mode at startup and every 10 s; the Guard accepts it only from the egress-proxy SVID and refuses an empty or unknown mode. A report counts for 30 s. No report, a stale one, or a reported `off` or `shadow` asks with `tainted_input`, as does either setting here off or shadow. While this process's `EGRESS_VM_GATE_MODE` is `enforce` and no fresh report is held, the Guard logs one warning until the next report arrives. Both copies of `EGRESS_VM_GATE_MODE` are rendered from `vmGateMode` in `deploy/services.yaml`. Helm and Compose are `enforce`, and this process's `GATE_MODE` is `enforce` in both. The Guard reads the path of a `files@1` edit only to add the shared-root taint label (a path starting with `/`), never to decide. The Computer Runtime's `ExecuteFileAction` confines every `files@1:write`, `edit` and `delete` to the agent's own folder `agents/<agent_id>/` or, through a leading `/`, the user's shared root, and refuses other agents' folders, `agents` itself, `uploads/`, `..`, percent-encoded and backslash paths with `path_outside_agent_folder`.

In enforce a tainted `write_reversible` action to a host with an allowlist entry or a live run grant is allowed with reason `taint_lifted_approved_host`, because the gate already decided that host. This loses a property: in enforce, content from a bad page can get something sent to an allowed site with no card. The taint ask stays for writes with no host (routine create and update, files delete, other `internal:*`), for `write_irreversible`, spend and every other risk class, and for a host that passes only by the override; a skip-all counts the call approved, which satisfies it. Hard rules, deny, always-ask and grant-level approve come first, and this lift never applies to them. Off and shadow never lift it.

## Sub-agents

`SPAWN_SUBAGENT` (action kind 8, tool ref `magnet.spawn_subagent`) creates a sub-agent: a child task of the same agent with a frozen ceiling of tools and skills. Only the agent runtime proposes it, on `ProposeAction` (any other caller gets `PermissionDenied` `caller_not_allowed`). The arguments carry the SHA-256 of the brief and of the name, the granted `tools` (`{tool_id, actions}`) and `skills`; the brief never reaches the Guard. Evaluation (`src/eval/spawn.rs`, `src/api/decide.rs` `spawn_decision`): the hard rules below, then always-ask entries, user rules and mode, then taint. There is no judge and no grant stage; the default is ALLOW (`spawn_allow`). A taint ASK is lifted in enforce mode like a message's or a delegation's (`handoff_taint_lifted`): the child task inherits the parent's taint for its whole run, and the destination gate asks at the child's own side effects.

Limits, counted per root task (the user's task whose tree it is), read from the environment and required to match the agent runtime's values:

| Variable                   | Meaning                                                             | Default | Accepted here                    |
| -------------------------- | ------------------------------------------------------------------- | ------- | -------------------------------- |
| `SUB_AGENT_MAX_CONCURRENT` | Sub-agents running at once                                          | 20      | positive integer (`i32`), no cap |
| `SUB_AGENT_MAX_DEPTH`      | Deepest sub-agent; a user's task is depth 0, its sub-agents depth 1 | 2       | positive integer (`i32`), no cap |
| `SUB_AGENT_MAX_TOTAL`      | Sub-agents ever created, every status and depth                     | 50      | positive integer (`i32`), no cap |

An unset or empty value is the default; zero, a negative number or text stops the Guard starting. The agent runtime accepts a narrower range (1 to 1000, 1 to 10 and 1 to 10000) and refuses an empty value. A Guard value above the runtime's range stops the runtime starting; the two must be set to the same numbers.

Hard rules of a spawn, in order; each is a BLOCK at stage `hard_rules`:

| Reason                        | Trigger                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `spawn_not_in_rooms`          | The task runs in a room, or its parent task is a room task (it was delegated out of a room).                                    |
| `sub_agent_depth_exceeded`    | The proposing task's depth plus 1 is above `SUB_AGENT_MAX_DEPTH`.                                                               |
| `sub_agent_total_reached`     | The root task already created `SUB_AGENT_MAX_TOTAL` sub-agents. Checked before the running count.                               |
| `sub_agent_limit_reached`     | `SUB_AGENT_MAX_CONCURRENT` sub-agents already run under the root task.                                                          |
| `spawn_arguments_invalid`     | `tools` or `skills` is missing or malformed in the arguments.                                                                   |
| `sub_agent_never_grantable`   | A requested tool and action is in `NEVER_GRANTABLE_TO_SUB_AGENTS`.                                                              |
| `sub_agent_tool_not_granted`  | The proposing agent holds no non-deny grant for a requested tool, or, when it is a sub-agent, its own ceiling lacks the action. |
| `sub_agent_skill_not_granted` | The proposing task is a sub-agent and a requested skill is not in its own ceiling.                                              |

A sub-agent's own tool calls are checked before the staged evaluation (`sub_agent_gate`): `sub_agent_never_grantable` for a tool and action on the never-grantable list, `sub_agent_tool_not_granted` when the call is outside its ceiling or the agent's grant for the tool is gone or denied. Any non-tool action kind from a sub-agent's task except a spawn (message, `request_review`, handoff, broadcast, `agent_request`, delegate) is a BLOCK with `sub_agent_action_not_allowed`: a sub-agent never messages or delegates. It may spawn, within the depth limit.

Reviewer: a sub-agent whose `runtime.sub_agent` row has a `review_id` is the reviewer the runtime starts for a plan review. Its tool calls and spawns are checked after the plan tool's caller limits and before routing (`src/eval/reviewer.rs`, `src/api/propose.rs` `reviewer_gate`, single and batch path). It may call only `REVIEWER_REFS`: `files@1:read`, `files@1:list`, `files@1:grep`, `files@1:glob`, `computer@1:exec`, `skills@1:read`, `plan@1:show` and `plan@1:record_review`. The rule narrows the ceiling and never allows what the ceiling, the grants or another stage refuses. Each refusal is a BLOCK at stage `hard_rules`: `reviewer_no_spawn` for any `SPAWN_SUBAGENT`; `reviewer_tool_not_allowed` for a tool ref outside `REVIEWER_REFS`, even one its ceiling lists; `reviewer_exec_not_safe` for a `computer@1:exec` unless `safe` is the boolean `true` and `cwd` a non-empty string, and for any exec with a `net` key, whatever its value (a safe run has no network and cannot change the working tree).

`NEVER_GRANTABLE_TO_SUB_AGENTS` (`src/config.rs`, mirrored in `@magnet/runtime-contracts`): `secrets:*`, `routines:*`, `skills:propose`, `rooms:post`, `computer:exec_root`, `computer:install_packages`, the lead's plan actions `plan:create`, `plan:update`, `plan:verify`, `plan:review`, `plan:finding`, `plan:checks`, `plan:ship` and `plan:state` (a sub-agent reads its plan, reports on its own task and writes notes, and never changes the plan itself), `magnet.delegate` and `magnet.send_agent_message`. An entry is `tool_id:action`, `tool_id:*` for every action, or a bare tool ref. A tool that needs approval is grantable and still asks the user.

### Plan tool

The plan tool's caller limits (`src/eval/plan.rs` `plan_check`) run on every plan tool call before the staged evaluation and before the ceiling check. Each refusal is a BLOCK at stage `hard_rules`, recorded as a decision; the plan store's SQL functions enforce the same limits again. A lead (a task that is not a sub-agent's) is refused only `record_review`. The reasons, in the order they are checked:

| Reason                | Trigger                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan_reviewer_only`  | `plan@1:record_review` from a caller that is not the reviewer the runtime started (its sub-agent row has no review).                                    |
| `plan_lead_only`      | A sub-agent calls `create`, `update`, `verify`, `review`, `finding`, `checks`, `ship` or `state`, or a reviewer anything but `show` or `record_review`. |
| `plan_not_linked`     | The sub-agent was started without a plan.                                                                                                               |
| `plan_not_yours`      | A sub-agent's call, other than `record_review`, whose `plan` argument is not its own plan.                                                              |
| `plan_task_not_yours` | A sub-agent's `plan@1:task` whose `ids` is not exactly its own plan task.                                                                               |
| `plan_map_read_only`  | A sub-agent's `plan@1:map` whose `op` is not `read`.                                                                                                    |

Desktop hold: of the computer actions, `move`, `click`, `type`, `key`, `scroll` and `set_value` drive the one mouse and keyboard, so one sub-agent per root task holds them at a time. Before such a call from a sub-agent the Guard calls `policy.claim_desktop(root_task_id, sub_agent_id)`; the first sub-agent to claim it keeps it until it ends, and any other sub-agent of the tree is blocked with `desktop_held_by_other_sub_agent`.

Records and approvals: `policy.policy_decision` and `policy.approval` carry a nullable `sub_agent_id` (migration `0147_sub_agent.sql`) for the decisions and approvals of a sub-agent's task, and the `policy.decision` event payload carries `sub_agent_id`. The Guard reads the sub-agent row and counts through the `SECURITY DEFINER` functions `policy.task_sub_agent`, `policy.running_sub_agent_count` and `policy.total_sub_agent_count`.

## Room delegation

A `DELEGATE` from a room task follows the room rule. The Guard reads the facts itself: the task's room (the thread of its own `task.created` event), that room's current `lead_agent_id` and members, and whether the task's `parent_task_id` is a room task.

- In a room only the current lead may delegate; anyone else is blocked with `room_delegate_not_lead`, as is every member of a room with no lead.
- The lead may delegate to any other current member, without the target being in its `can_delegate_to`. A target that is not a current member, or is the lead itself, is blocked with `room_delegate_not_member`. Members added later count at once, and a lead change moves the right to the new lead.
- Room delegation is one step deep (`MAX_ROOM_DELEGATION_DEPTH`): a task delegated out of a room may not delegate, and is blocked with `room_delegation_depth_exceeded`.
- Every other stage runs as for any delegation: the message hard rules, `MAX_DELEGATION_DEPTH`, always-ask, user rules and mode, taint and the hand-off lift.
- A delegation from a task that is neither a room task nor delegated from one is unchanged: the target must be in `can_delegate_to`.
- A database error while reading these facts fails the proposal; it never counts as "not in a room".

## Destination cards from the Egress Proxy

`RaiseEgressApproval` raises a card for a host the proxy refused, for the agent's most recent unfinished task that has a run.

`CheckEgress` and `RaiseEgressApproval` take the host and the port in separate fields, and a host carrying a `:` is refused with `host_not_exact`. A port above 65535 is refused with `port_out_of_range`. Both handlers work on the egress key, built in `src/api/egress_key.rs`. For port 0 (unspecified, meaning 443), 80 and 443 the key is the bare host, as before. For any other port it is `host:port`, with an IPv6 literal in brackets. The key is what the allowlist row, the run grant, the card's `egress:<key>` destination, its `host` argument and its one-pending-card lock name. So a bare-host row or grant never covers a non-web port, and a `host:port` row or grant covers only that port. `policy.is_egress_key` (migration 0134) accepts an exact host, or `host:port` with a port of 1-65535 other than 80 and 443; the host checks of `policy.destination_allow` and `policy.run_grant` use it. A skip-all, the user's or the agent's, lifts the gate for every key, web and non-web `host:port` alike. The user-control lock and the agent's override lift it for the web ports only (0, 80, 443). Without a skip-all, any other port still needs its own `host:port` row or run grant, so it raises a card.

- Approving a card writes a run grant for the host and the run the card names, whatever the scope and from any channel, because a CONNECT has no action to bind "once" to. In enforce the refusals of a run scope apply. Outside enforce a once approve is recorded with no grant and a run scope is refused.
- Denying a card holds for that agent, run and host: no new card appears and the answer is `DENIED`. A later run asks again, an expired card does not count as denied, and a later allowlist entry or run grant still allows the host.
- A routine's task is unattended: no card is raised, the answer is `UNATTENDED`, and `policy.destination_refused` is appended, as on the tool path, once per task and host (the proxy retries; a refused tool call appends one each).
- Known limit: these cards do not reach Slack or other channels; they appear in the web list. This fails closed.
- Known limit: the proxy has no task, so the Guard decides attended or unattended, and the run, from the agent's most recent unfinished task.
- Known limit: `policy.destination_refused` is one event per task and host, so a tool refusal for a task and host suppresses a later proxy refusal for them.

The flip needs the Guard and the proxy: `GATE_MODE=enforce` here and `EGRESS_VM_GATE_MODE=enforce` on the proxy, which then reports `enforce` with `ReportEgressGateMode`. The computer taint exemption follows that report, so it holds only while the proxy keeps reporting `enforce` within 30 s. The worker has no setting of its own: it reads the mode with `GetGateMode` and caches it for 30 s, so its new taint sources follow the Guard. When a read fails under an agent's identity it marks that agent's taint as under `enforce`, and a healthy read by any agent serves all of them, so the Guard rolls before the worker. The proxy rolls before the new VM image, because a new image against an old proxy feeds the identity line to HTTP parsing.

## Tests

The labels table is unit-tested in `src/eval/taint.rs` (`labels_to_write`). `tests/taint_floor.rs` reads the stored floor back after an Enforce ALLOW, checks that Off and Shadow write nothing, and checks that the agent skip-all lets a floor-tainted send through; `packages/db/src/guard-taint.db.test.ts` covers the `policy.taint_task` grants, tenant scoping and the grow-only trigger.

DB-backed integration tests run when `DATABASE_URL` is set (and fail instead of skipping when `REQUIRE_INTEGRATION_SERVICES=1`). The tests connect as the `magnet_policy_guard` login with password `POLICY_GUARD_DB_PASSWORD`, to the database `DATABASE_URL` names. Seeding other services' rows goes through `DATABASE_URL` as the migrator role `magnet`, so `DATABASE_URL`'s login must be able to `SET ROLE` to `magnet`. Every test connection runs `SET ROLE` to `GUARD_TEST_DB_ROLE` (default `magnet_policy_guard`; a plain identifier) and then asserts that the role is neither `SUPERUSER` nor `BYPASSRLS`; otherwise row-level security would be bypassed and the RLS assertions would prove nothing. Production `Store::connect` is unchanged.

## Replaying the destination gate

`scripts/replay-egress-gate.mjs` replays the shadow destination gate over a saved log. Compose does not log shadow decisions by default; set the Guard's `GATE_MODE`, this service's `EGRESS_VM_GATE_MODE` and the egress proxy's `EGRESS_VM_GATE_MODE` to `shadow` to get them. It reads two files and prints a report to stdout:

```sh
node scripts/replay-egress-gate.mjs <decision-log> <tasks.csv> [--allow-file <path>]
```

- `<decision-log>`: the service log, one JSON object per line. Lines that are not JSON, or whose `target` is not `egress.decision`, are skipped and counted.
- `<tasks.csv>`: a header line `task_id,run_id,agent_id,started_at,finished_at`, then one task per row. Fields must not contain commas.
- `--allow-file <path>` (optional): exact hosts, one per line, normalized the same way. Blank lines are ignored.

A decision line joins to a run when its `fields.agent_id` equals the task's `agent_id` and its `timestamp` falls inside the task's `started_at` to `finished_at` window. A decision that fits several windows joins the first task in the CSV. Lines that join no run are counted, not dropped.

Hosts are normalized as `crates/service-kit/src/host.rs` does. A card is one per agent, run and host. Two cases are printed, or three with `--allow-file`:

- nothing remembered: every distinct host in a run is carded;
- exact hosts remembered: a host is carded only the first time its agent sees it, across runs;
- listed hosts allowed (only with `--allow-file`): as the previous case, and hosts in the file are never carded.

The report also gives runs seen, runs with a host outside the allow file (every host is outside when none is given), per-run host counts, and the worst run by distinct hosts. The numbers describe the given sample only.
