# policy-guard

The Policy Guard is the sole authority for agent actions and approvals: it evaluates proposed actions, persists decisions, mints Execution Tokens, and records approval decisions and standing rules (sole writer of `policy.approval` and `policy.policy_rule`).

It serves `/healthz` (default port 4200) and the mTLS `guard.v1.PolicyGuard` gRPC server (default port 4201).

## RPCs

| RPC                                                                                                                                 | Caller (SVID)        | Notes                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProposeAction`                                                                                                                     | `/agent/<id>`        | Evaluates one action; ASK creates an approval and `approval.requested`.                                                                                                                                                                                                                                                                                                                                     |
| `ProposeActions`                                                                                                                    | `/agent/<id>`        | Batch form of `ProposeAction`.                                                                                                                                                                                                                                                                                                                                                                              |
| `DecideApproval`                                                                                                                    | `/platform-api` only | Validates the user's OIDC token itself (JWKS), checks the echoed action hash, expiry and step-up (`write_irreversible`/`spend` need the step-up `acr` and a fresh `auth_time`), records the decision idempotently, appends `approval.decided` and signals the task workflow `approvalResolved` over Temporal gRPC. A repeat of the same decision succeeds and re-signals.                                   |
| `GetGateSwitches`, `SetSkipAll`, `SetAgentOverride`                                                                                 | `/platform-api` only | The user's gate switches. `GetGateSwitches` also says the Guard's `gate_mode`.                                                                                                                                                                                                                                                                                                                              |
| `GetGateMode`                                                                                                                       | `/agent/<id>`        | The Guard's `gate_mode`, for the worker's new taint sources. No user.                                                                                                                                                                                                                                                                                                                                       |
| `ListDestinationAllow`, `AddDestinationAllow`, `RemoveDestinationAllow`                                                             | `/platform-api` only | The user's allowlist: exact hosts through the shared normalizer, for one owned agent or all. One event per change. Remove revokes: it deletes every source's row for that host in that scope, and its event lists the sources removed.                                                                                                                                                                      |
| `ListDestinationBundles`, `AddDestinationBundle`, `EditDestinationBundle`, `RemoveDestinationBundle`, `SetDestinationBundleAllowed` | `/platform-api` only | The user's bundles. A bundle takes effect through allowlist rows with source `bundle:<id>`; off and remove take back only those. Each source holds its own row, so turning a bundle off leaves a host another allowed bundle or a hand-added entry holds. A host removed from the allowlist stays removed when an allowed bundle is edited; turning the bundle off and on writes it again. None is shipped. |
| `GrantRunDestinations`                                                                                                              | `/platform-api` only | The pre-flight: run grants for exact hosts, for the agent and run of one of the user's live tasks. Enforce only. A high-risk action never uses a grant.                                                                                                                                                                                                                                                     |
| `ConvertApprovalToRule`                                                                                                             | `/platform-api` only | Turns an approved action into a standing `allow` rule; never for always-ask actions. Idempotent per approval.                                                                                                                                                                                                                                                                                               |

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

## Taint in enforce

With `GATE_MODE=enforce` taint is not part of the judge's input and a tainted agent hand-off (message or delegation) is allowed with reason `handoff_taint_lifted`, in unattended runs too. A judge ASK on `files@1:write` that taint caused no longer applies: that write has no host, so the destination gate skips it, and it is exempt from the taint ASK. A tainted reversible write on `internal:computer` (including `computer@1:exec`) stays allowed only when this process's `GATE_MODE` and `EGRESS_VM_GATE_MODE` are both `enforce` and the Guard holds a fresh `enforce` report from the proxy. The egress proxy sends `ReportEgressGateMode` with its own VM gate mode at startup and every 10 s; the Guard accepts it only from the egress-proxy SVID and refuses an empty or unknown mode. A report counts for 30 s. No report, a stale one, or a reported `off` or `shadow` asks with `tainted_input`, as does either setting here off or shadow. While this process's `EGRESS_VM_GATE_MODE` is `enforce` and no fresh report is held, the Guard logs one warning until the next report arrives. Both copies of `EGRESS_VM_GATE_MODE` are rendered from `vmGateMode` in `deploy/services.yaml`. Helm is `enforce`; Compose is `shadow`, with this process's `GATE_MODE` set to `shadow` as well. The Guard does not read the write's path. The Computer Runtime's `ExecuteFileAction` confines every `files@1:write` to `agents/<agent_id>/` and refuses `/`-prefixed, `..`, percent-encoded and backslash paths with `path_outside_agent_folder`, so the write only reaches the agent's own folder. The shared root, `uploads/` and other agents' folders are out of its reach.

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

DB-backed integration tests run when `DATABASE_URL` is set (and fail instead of skipping when `REQUIRE_INTEGRATION_SERVICES=1`). Every test connection runs `SET ROLE` to `GUARD_TEST_DB_ROLE` (default `magnet`; a plain identifier) and then asserts that the role is neither `SUPERUSER` nor `BYPASSRLS`; otherwise row-level security would be bypassed and the RLS assertions would prove nothing. `DATABASE_URL` may therefore log in as a superuser (e.g. `postgres`) as long as it may `SET ROLE` to the unprivileged test role. Production `Store::connect` is unchanged.

## Replaying the destination gate

`scripts/replay-egress-gate.mjs` replays the shadow destination gate over a saved log. It reads two files and prints a report to stdout:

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
