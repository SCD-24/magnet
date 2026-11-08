# policy-guard

The Policy Guard is the sole authority for agent actions and approvals: it evaluates proposed actions, persists decisions, mints Execution Tokens, and records approval decisions and standing rules (sole writer of `policy.approval` and `policy.policy_rule`).

It serves `/healthz` (default port 4200) and the mTLS `guard.v1.PolicyGuard` gRPC server (default port 4201).

## RPCs

| RPC                                                                                                                                 | Caller (SVID)             | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProposeAction`                                                                                                                     | `/agent/<id>`             | Evaluates one action; ASK creates an approval and `approval.requested`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ProposeActions`                                                                                                                    | `/agent/<id>`             | Batch form of `ProposeAction`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DecideApproval`                                                                                                                    | `/platform-api` only      | Validates the user's OIDC token itself (JWKS), checks the echoed action hash, expiry and step-up (`write_irreversible`/`spend` need the step-up `acr` and a fresh `auth_time`), records the decision idempotently, appends `approval.decided` and signals the task workflow `approvalResolved` over Temporal gRPC. A repeat of the same decision succeeds and re-signals.                                                                                                                                                                                                                                                                                                         |
| `GetGateSwitches`, `SetSkipAll`, `SetAgentOverride`, `SetAgentSkipAll`                                                              | `/platform-api` only      | The user's gate switches. `GetGateSwitches` also says the Guard's `gate_mode` and lists the agents with a skip-all. The per-agent switch (`SetAgentSkipAll`, step-up to turn on, the user's own agent only) lifts what the per-user skip-all lifts AND the taint ask (the check made after the agent reads outside content), which the per-user switch does not lift. Both also lift the built-in always-ask of a desktop `start_program` (audited with the switch's reason), but never in an unattended task. Both still keep hard rules, deny rules, always-ask rules, the built-in always-ask of `install_packages`, proactive mode, the judge block and an unavailable judge. |
| `GetGateMode`                                                                                                                       | `/agent/<id>`             | The Guard's `gate_mode`, for the worker's taint sources. No user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ListDestinationAllow`, `AddDestinationAllow`, `RemoveDestinationAllow`                                                             | `/platform-api` only      | The user's allowlist: exact hosts through the shared normalizer, for one owned agent or all. One event per change. Remove revokes: it deletes every source's row for that host in that scope, and its event lists the sources removed.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ListDestinationBundles`, `AddDestinationBundle`, `EditDestinationBundle`, `RemoveDestinationBundle`, `SetDestinationBundleAllowed` | `/platform-api` only      | The user's bundles. A bundle takes effect through allowlist rows with source `bundle:<id>`; off and remove take back only those. Each source holds its own row, so turning a bundle off leaves a host another allowed bundle or a hand-added entry holds. A host removed from the allowlist stays removed when an allowed bundle is edited; turning the bundle off and on writes it again. None is shipped.                                                                                                                                                                                                                                                                       |
| `GrantRunDestinations`                                                                                                              | `/platform-api` only      | The pre-flight: run grants for exact hosts, for the agent and run of one of the user's live tasks. Enforce only. A high-risk action never uses a grant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ConvertApprovalToRule`                                                                                                             | `/platform-api` only      | Turns an approved action into a standing `allow` rule; never for always-ask actions. Idempotent per approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IntrospectMcpServer`                                                                                                               | `/tool-mcp-registry` only | Lists one page of a registered MCP server's tools. See "MCP introspection".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Stable `FailedPrecondition` messages: `approval_expired`, `already_decided`, `action_hash_mismatch`, `step_up_required`, `not_approved`, `not_convertible`. `Unauthenticated` = bad token, `PermissionDenied` = disallowed caller or unknown user, `NotFound` = approval not visible to the user.

## Environment

Required: `DATABASE_URL`, `PRINCIPALS_URL`, `TOOL_RISK_URL`, `EXECUTOR_URL`, `INTENT_JUDGE_URL`, `EGRESS_KEYS_URL`, `GUARD_SIGNING_KEY_DIR`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `USER_DIRECTORY_URL`, `TEMPORAL_ADDRESS` (`host:port`, e.g. `localhost:7233`), `TEMPORAL_NAMESPACE`, plus the `GUARD_TLS_*` mTLS material.

Optional: `OIDC_JWKS_URL` (override; by default the JWKS is discovered from `${OIDC_ISSUER}/.well-known/openid-configuration`), `STEP_UP_ACR` (default `stepup`, the Keycloak LoA 2 acr in `infra/keycloak/magnet-realm.json`), `STEP_UP_MAX_AGE_SECS` (default `300`), `INTENT_JUDGE_TIMEOUT_MS` (default `5000`; per-request judge deadline, a miss answers ASK), `COMPUTER_KEYS_URL` (Computer Runtime gRPC `KeyDistribution` URL, e.g. `https://computer-runtime:4241`; unset or empty means no keys are pushed there, so computer and file actions are refused), `COMPUTER_DECISION_TTL_SECS` (default `60`, at most `300`), `GATE_MODE` (`off`, `shadow` or `enforce`; unset is off), `EGRESS_VM_GATE_MODE` (same three values; unset is off, and only `enforce` keeps a tainted computer write exempt from the taint ask), `PORT`, `GRPC_PORT`, `LOG_LEVEL`.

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

## Taint in enforce

In enforce the Guard grows the task's taint itself. When it ALLOWs a tool call whose result carries outside content, it adds that call's label to `runtime.task.inherited_taint` in the same transaction as the decision, through `policy.taint_task`. The worker-reported taint is still unioned in as an extra input. Off and shadow write nothing, except for an MCP tool: its label is written in every gate mode, and no approved host or agent skip-all lifts its ask, which uses the reason `tainted_connector_input`. The column only grows: a trigger rejects any UPDATE that drops a label, from every role. The only label is `web`. These calls write it:

| Call                                                                            | Label written |
| ------------------------------------------------------------------------------- | ------------- |
| `web_fetch@*`, `web_search@*`                                                   | `web`         |
| A read-risk connector call (not run by the runtime or the worker)               | `web`         |
| `computer@*`, any action                                                        | `web`         |
| `files@1:view`                                                                  | `web`         |
| `files@1:read`, `grep`, `glob` or `list` with a `/`-prefixed `path` or `prefix` | `web`         |
| `rooms@1:read`                                                                  | `web`         |

A bare relative files path, such as `notes/a.txt`, is the agent's own folder and writes nothing. Agent-runtime copies the sender task's stored taint to the recipient and to delegated child tasks.

Known gaps:

1. A label written by one item of a `ProposeActions` batch is not seen by the other items of that batch. They see it from the task's next proposal or batch on.
2. The taint of a delegate's returned result is not covered by the ALLOW write.
3. The write follows the ALLOW of the call, not the result bytes, so a fetch that errors still taints the task.
4. A PDF read with a bare relative path is tainted by the worker but not labelled by the Guard, which cannot see the file type.

With `GATE_MODE=enforce` taint is not part of the judge's input and a tainted agent hand-off (message or delegation) is allowed with reason `handoff_taint_lifted`, in unattended runs too. A judge ASK on `files@1:write` that taint caused no longer applies: that write has no host, so the destination gate skips it, and it is exempt from the taint ASK. A tainted reversible write on `internal:computer` (including `computer@1:exec`) stays allowed only when this process's `GATE_MODE` and `EGRESS_VM_GATE_MODE` are both `enforce` and the Guard holds a fresh `enforce` report from the proxy. The egress proxy sends `ReportEgressGateMode` with its own VM gate mode at startup and every 10 s; the Guard accepts it only from the egress-proxy SVID and refuses an empty or unknown mode. A report counts for 30 s. No report, a stale one, or a reported `off` or `shadow` asks with `tainted_input`, as does either setting here off or shadow. While this process's `EGRESS_VM_GATE_MODE` is `enforce` and no fresh report is held, the Guard logs one warning until the next report arrives. Both copies of `EGRESS_VM_GATE_MODE` are rendered from `vmGateMode` in `deploy/services.yaml`. Helm and Compose are `enforce`, and this process's `GATE_MODE` is `enforce` in both. The Guard does not read the write's path. The Computer Runtime's `ExecuteFileAction` confines every `files@1:write` to `agents/<agent_id>/` and refuses `/`-prefixed, `..`, percent-encoded and backslash paths with `path_outside_agent_folder`, so the write only reaches the agent's own folder. The shared root, `uploads/` and other agents' folders are out of its reach.

In enforce a tainted `write_reversible` action to a host with an allowlist entry or a live run grant is allowed with reason `taint_lifted_approved_host`, because the gate already decided that host. This loses a property: in enforce, content from a bad page can get something sent to an allowed site with no card. The taint ask stays for writes with no host (routine create and update, files delete, other `internal:*`), for `write_irreversible`, spend and every other risk class, and for a host that passes only by the override or skip-all. Hard rules, deny, always-ask and grant-level approve come first and are never lifted. Off and shadow never lift it.

## Destination cards from the Egress Proxy

`RaiseEgressApproval` raises a card for a host the proxy refused, for the agent's most recent unfinished task that has a run.

- Approving a card writes a run grant for the host and the run the card names, whatever the scope and from any channel, because a CONNECT has no action to bind "once" to. In enforce the refusals of a run scope apply. Outside enforce a once approve is recorded with no grant and a run scope is refused.
- Denying a card holds for that agent, run and host: no new card appears and the answer is `DENIED`. A later run asks again, an expired card does not count as denied, and a later allowlist entry or run grant still allows the host.
- A routine's task is unattended: no card is raised, the answer is `UNATTENDED`, and `policy.destination_refused` is appended, as on the tool path, once per task and host (the proxy retries; a refused tool call appends one each).
- Known limit: these cards do not reach Slack or other channels; they appear in the web list. This fails closed.
- Known limit: the proxy has no task, so the Guard decides attended or unattended, and the run, from the agent's most recent unfinished task.
- Known limit: `policy.destination_refused` is one event per task and host, so a tool refusal for a task and host suppresses a later proxy refusal for them.

The flip needs the Guard and the proxy: `GATE_MODE=enforce` here and `EGRESS_VM_GATE_MODE=enforce` on the proxy, which then reports `enforce` with `ReportEgressGateMode`. The computer taint exemption follows that report, so it holds only while the proxy keeps reporting `enforce` within 30 s. The worker has no setting of its own: it reads the mode with `GetGateMode` and caches it for 30 s, so its new taint sources follow the Guard. When a read fails under an agent's identity it marks that agent's taint as under `enforce`, and a healthy read by any agent serves all of them, so the Guard rolls before the worker. The proxy rolls before the new VM image, because a new image against an old proxy feeds the identity line to HTTP parsing.

## Tests

The labels table is unit-tested in `src/eval/taint.rs` (`labels_to_write`). `tests/taint_floor.rs` reads the stored floor back after an Enforce ALLOW, checks that Off and Shadow write nothing, and checks that the agent skip-all lift still applies; `packages/db/src/guard-taint.db.test.ts` covers the `policy.taint_task` grants, tenant scoping and the grow-only trigger.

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
