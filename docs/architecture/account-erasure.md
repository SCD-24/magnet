# Account erasure (E2, #1430)

Status: **slice 1 and slice 2 parts 1 to 5 are built.** A user can file and cancel an erasure
request. While it is open the account is gated. When it is filed, tasks then in flight are cancelled
and running VMs are paused, once and best effort; a later wake can still start a task (see Known
gaps). **Nothing is deleted yet.** Some building blocks of slice 3 exist (`EraseUserComputers`,
migrations 0341, 0343, 0346 and 0347), but no worker claims a request. See
[account-erasure-worker.md](account-erasure-worker.md).

## The request (migration 0310)

`registry.erasure_request` holds one row per request: `id`, `user_id`, `requested_at`, `reauth_at`
(the token's `auth_time` at the request), `grace_until`, `state` (`pending`, `cancelled`, `running`,
`done`), and the job fields `stage`, `cursor` and `attempts` that slice 3 will use.

- **Grace period.** `grace_until` is `clock_timestamp() + 14 days`, a column default, so it is the
  database clock's and never comes from a request. A CHECK (`grace_until >= requested_at + 14 days`)
  keeps a later code path from shortening it. No role may write the column.
- **One open request.** A partial unique index allows one `pending` or `running` row per user. A
  cancel (or a finished request) frees it.
- **Tenant isolation.** Row-level security is forced, with `tenant_isolation` on `app.user_id`. The
  row has no foreign key to the user, so a later slice can delete the account and keep the record.
- **Role.** Platform API acts as the `NOLOGIN` role `platform_api_erasure` (`SET LOCAL ROLE` inside
  the user's transaction, granted to the login `INHERIT FALSE, SET TRUE`): SELECT, INSERT of `id`,
  `user_id` and `reauth_at`, UPDATE of `state` and `cancelled_at`, no DELETE. If the role cannot be
  assumed the route answers 503 and writes nothing.
- **State transitions (migration 0312).** The column grant lets the role write `state`, so a
  `BEFORE UPDATE` trigger (`registry.erasure_request_guard_state`) lets `platform_api_erasure` make
  one change only: its own row from `pending` to `cancelled`. Any other state change (`running`,
  `done`, `pending` again, a reopened `cancelled` row) raises 42501. An update that leaves a
  `cancelled` row as it is stays allowed. The trigger does not restrict other roles: the job role of
  the later slice gets its own grant and its own rules. The job must still check
  `state = 'pending' AND grace_until <= now()` in SQL.

## Routes (platform-api)

| Method | Path                  | Behaviour                                                                                                                                                                                                                                                                                                                                              |
| ------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/v1/account/erasure` | Needs a fresh step-up (`acr` step-up, `auth_time` at most 300 s old; else 403 `step_up_required`). Body is empty: a field such as `grace_until` or `user_id` is a 400. 202 `{id, grace_until}`; 409 `erasure_pending` with the open request's `grace_until`; 429 `rate_limited` with `Retry-After` after 5 requests in an hour (counted in the table). |
| DELETE | `/v1/account/erasure` | Same step-up gate. Cancels the pending request: 200 `{id, state: "cancelled"}`; 404 `no_pending_request`.                                                                                                                                                                                                                                              |
| GET    | `/v1/account/erasure` | The latest request `{id, state, requested_at, grace_until, cancelled_at}`, or `{state: "none"}`. No step-up.                                                                                                                                                                                                                                           |

Each request and cancel appends one event, `account.erasure_requested` or `account.erasure_cancelled`
(trust `user`, source `platform-api`), with `request_id` and `grace_until` only: no address, no
path. Both are platform-internal types, so triggers never fire on them. Logs carry the event name
and outcome only.

## Derived status `erasure_pending` (slice 2, part 1, 0313)

`registry.get_account_status` answers `erasure_pending` for an `approved` account while the user has a
request in state `pending` or `running`. It is derived and never stored (`registry.account_status` is
unchanged), so an admin approve or restore cannot lift it and a cancel lifts it at once. Precedence:
`rejected` > `suspended` > `erasure_pending` > `pending`; a `done` or `cancelled` request does not
block. `registry_owner` reads the request table through a SELECT-only policy; `registry_service` and
`scheduler_service` still cannot read it. Consumers of `get_account_status` today: Agent Registry
(`resolveUser`, `getAccountStatus`, so Policy Guard and Event Ingestion refuse the status because
they accept only `approved`) and the Task Scheduler, whose gate is now an allow-list (`approved`,
`pending`, `rejected` run; `suspended`, `erasure_pending` and anything unknown start no run).

## Platform API gate (slice 2, part 2, 0314)

`registry.ensure_user` (what Platform API's gate reads) now returns `registry.get_account_status` for an
existing user, so it answers `erasure_pending` too. `assertAccountApproved` maps it to 403
`account_erasure_pending` (`AccountGateCode`), for HTTP routes, the event stream, the computer stream
and the 30 s `AccountWatch` re-check (which closes open sockets with that code).

- **Allow-list.** `authenticate` lets an `erasure_pending` account through on exactly `GET` and
  `DELETE /v1/account/erasure` (`isErasureGateRoute`: exact method, exact normalised path, no prefix),
  so the user can read and cancel the request. `POST` is refused (a request is open). `/v1/me` is not
  allowed. No other status gets the exception: `suspended`, `rejected` and `pending` stay refused on
  these routes too. The cancel keeps its fresh step-up check.
- **Cache.** `POST` and `DELETE /v1/account/erasure` drop the user's EnsureUser cache entry in the
  serving replica after the transaction (also when it fails, as the outcome of a failed commit is
  unknown), so that replica's next request sees the new status at once. Other replicas may serve a
  cached `approved` answer for up to `USER_CACHE_TTL_MS` (30 s), and a cancel is seen by them at once
  because only `approved` is ever cached.
- **Lookup failure** stays fail closed (503 from the gate, as today); nothing defaults to `approved`.

## Cancelling running tasks (slice 2, part 3, 0315)

Agent Runtime's `account-erasure-router` subscriber reads `account.erasure_requested` (trust `user`, source `platform-api`;
migration 0315 adds the type to `runtime_subscriber_read`). For the event's user it lists every
unfinished task that has a workflow (any agent, 200 per page, ordered by id) and cancels each one
the way a user's Stop does (`cancelAll`: the `user` reason signal, then the workflow cancel; a task
whose workflow is gone is closed and `task.cancelled` recorded). A cancel that fails is logged and
not retried; a database error throws and the subscriber retries the event. Tasks are read under the
event's user. The cursor starts at "now", so a request from before the subscriber existed cancels
nothing. Cancelling the request does not bring cancelled tasks back.

Known gaps:

- **No new-task gate in agent-runtime.** The handler only ends work in flight. Agent Runtime has no
  account-status check of its own: `handleWakeFired` and `createTaskFromSeed` do not read the erasure
  request, so a wake or message that arrives after the event can still start a task unless a gate
  upstream of agent-runtime refuses it. A task started after the request is not cancelled here
  either. Gating task creation on the account status is not part of this change.
- **Tasks with `workflow_id IS NULL` are skipped.** The lookup lists only tasks that have a workflow
  (there is no workflow to signal or cancel for the others), so such a task is left as it is.

### Stopping VMs (slice 2, part 3)

After the tasks, the same handler pauses the user's running VMs (`account-erasure-vms.ts`): for each
agent the user owns (read under the event's user) it asks computer-runtime `GetStatus` and, when the
VM is `RUNNING`, calls `Sleep` (RUNNING to PAUSED, the step the idle loop takes; the idle loop then
hibernates it later). Nothing is deleted. No VM, or a VM that is already paused, hibernated, archived
or failed, is left alone; a VM that left `RUNNING` between the two calls is accepted. Agents on the
shared VM find it already paused after the first. Without `COMPUTER_URL` the VMs are left (logged
by count only as `vms: null`). A cancel of the request does not undo the pause: the next task or
login wakes the VM as usual.

A VM that cannot be paused (still `STARTING`, or any other computer-runtime error or timeout) does
**not** fail the event. The subscriber retries a failing event without a cap, so one stuck VM would
hold the cursor and delay every later erasure request of every user. Instead the handler records the
alert `account_erasure.vm_pause_failed` (`agentId`, the Connect code name or `vm_starting`; never
the error message), goes on to the user's other agents and completes the event. In production the
alert is one error-level log line (`alert: true`) without the `userId`, not an Event Log row; the
agent id identifies the VM. The VM is not retried by this subscriber: it stays up until the idle loop
pauses it (which a keep-awake program or a new task can postpone, because agent-runtime has no
erasure gate yet) or an operator acts on the alert. The task cancels run first and are unaffected. A database error reading the agents still
throws and the event is retried like any database error. The 60 s `Sleep` deadline bounds one call,
so a user with many agents on slow VMs can take that long per agent.

## Policy Guard (slice 2, part 4)

`ProposeAction` and `ProposeActions` read `UserDirectory.GetAccountStatus` for the task's owner and BLOCK every
action (stage `hard_rules`, reason `account_erasure_pending`) while it answers `erasure_pending`, so a workflow that is
still running cannot obtain Execution Tokens until the task cancels reach it. Only `erasure_pending` is refused by this
rule; other statuses are decided as before. One registry read per single proposal and one per batch, not cached; a failed
read fails the proposal (`Unavailable`), never `approved`. The agent worker maps the reason to a hint. See
`services/policy-guard/README.md`, "The owner's account status".

## Not in this slice

- Revoking sessions and tokens, archiving agents (slice 2).
- The email notice (slice 2).
- The rest of the login block (slice 2, later parts): session revoke (Keycloak) is not wired yet (design: [account-erasure-keycloak.md](account-erasure-keycloak.md)).
- The erasure job and its stages (slice 3 and later). Design of the worker (gate, short-lived Vault
  token, delete-count alert): [account-erasure-worker.md](account-erasure-worker.md).
- UI.

## Secrets inventory (slice 2, part 5)

What the erasure job (slice 3) must delete, from a read of the code at this commit. Nothing here deletes
anything: the only code added is the policy file `infra/vault/erasure-worker.hcl` and a test, and
neither is wired to a token, a chart or a job yet.

### Vault KV v2 (mount `secret/`), all under `users/<uid>/`

| Family | Written by | Read by | Delete that exists today (metadata DELETE, all versions) |
| --- | --- | --- | --- |
| `users/<uid>/llm/<provider>` (model provider key or OAuth token) | model-gateway | model-gateway | model-gateway, `llm/*` |
| `users/<uid>/llm-pending/<provider>` (sign-in flow state) | model-gateway | model-gateway | model-gateway, `llm-pending/*` |
| `users/<uid>/creds/web-search` | model-gateway | egress-proxy | model-gateway |
| `users/<uid>/creds/user.<name>` (one per `runtime.user_secret` row) | model-gateway | egress-proxy | model-gateway, `creds/user.*` |
| `users/<uid>/hosts/<host>` (routes per host) | model-gateway | egress-proxy | model-gateway, when the last route goes |
| `users/<uid>/creds/conn.<id>` (connector credential) | oauth-broker | egress-proxy | oauth-broker, `creds/conn.*` |
| `users/<uid>/oauth/conn.<id>` (OAuth refresh record) | oauth-broker | oauth-broker | oauth-broker, `oauth/conn.*` |

Each service can delete its own families; that is the revoke path and it stays as it is. **No Helm
policy can list `users/<uid>/` or delete across families**: oauth-broker lists `users/` and
`users/+/oauth/` only, model-gateway and egress-proxy list nothing. Only the Compose-wide
`magnet-services` policy has `read, list, delete` on `secret/metadata/users/*`. So nothing today finds a
family that is not in this table, and a family added later would be left behind silently.

**The erasure identity.** `infra/vault/erasure-worker.hcl` (policy `magnet-erasure-worker`) is the
policy of the job that will sweep the whole of `users/<uid>/`: `list` on `secret/metadata/users/+/` and
`secret/metadata/users/+/*`, `delete` on `secret/metadata/users/+/*`. It has **no `secret/data/` path**,
no `read`, `create` or `update`, no `users/` list and no `sys/` or `auth/`: a compromised worker can
destroy credentials but never read or plant one. It is deliberately not given to oauth-broker or
model-gateway (they face the internet) and is not in `deploy/helm/magnet/files/vault-policies/`, so
nothing ships it and no token carries it. Slice 3 adds the worker, its own Kubernetes service account
role and the token wiring. `infra/vault-erasure-policy.test.ts` pins the shape and fails when a
service policy gains a key family that is not listed here.

### Postgres rows that hold or point at a secret

| Table | Holds | Erasure |
| --- | --- | --- |
| `runtime.user_secret` | name, host, scheme, header, username, status, `reason` (free text up to 500 characters written by an agent, can carry personal data), `requested_by_agent`, `task_id`: no value (that is in Vault `creds/user.<name>`). Revoked rows stay | delete the rows (slice 3), do not keep a name-only tombstone |
| `tools.oauth_connection` | `vault_ref`, provider, scopes, status (a pointer, not a secret) | delete the rows; a revoke only marks them |
| `tools.mcp_server` | url, auth method, pinned tools, status, `credential_handle` (a handle name) | no value column; delete with the user's connections |
| `runtime.secret_window`, `runtime.secret_exec_end` | ids only (user, agent, VM, task, exec) and times: no value (#45). A window is one open permission to use a secret during one exec; a marker records that an exec ended | the user delete removes both (trigger `runtime.purge_user_dev_settings`, stage 8; 0330); `registry.purge_agent` removes the agent's windows (stage 3); a secret's own delete removes its windows (0324, cascade). Markers name no agent, so they go with the user |
| `runtime.user_secret_host_generation` | user, host name and a write counter (a number): no value (#123, 0331). The model gateway orders the writes of one host by it | the user delete removes the rows (trigger `runtime.purge_user_dev_settings`, stage 8; 0331). Since 0333 platform-api takes the generation from `runtime.user_secret_generation_seq` (one number series, no user data) and no longer reads this table, which stays for a rolling deploy and goes in a later migration |
| `policy.execution_token` | jti, user, agent, action hash, destination, `credential_handle` name, expiry | no secret; policy-guard's sweep deletes a token 24 h after it expires |

`registry.channel_identity` (address), `registry.channel_link_code` (a hash) and
`registry.channel_thread` are personal data, not secrets; they belong to the personal-data inventory and
are listed here so they are not lost.

### Not covered by code yet (decisions for slice 3 and later)

- **Provider-side revocation.** Deleting our copy does not invalidate a token that sits in a backup or
  a log. Before the Vault delete, revoke OAuth refresh tokens at the provider where it has an endpoint.
  A pasted API key cannot be revoked by us: the confirmation must tell the user to rotate it.
- **Caches.** A deleted secret stays usable until the cache drops it: model-gateway credential cache
  300 s (`CACHE_TTL_MS`), 30 s for a miss and for the presence check; egress-proxy host index 30 s
  (`INDEX_TTL`), VM credential record 5 s. The credential cache of egress-proxy and oauth-broker was
  not read. The stage must invalidate or wait out the longest bound before it reports `done`; the
  gates cover the window only while the status is `erasure_pending`.
- **Hold the request.** The request stays `running`, and the account `erasure_pending`, until a
  re-list of `users/<uid>/` is empty and the row counts above are zero. A stage that keeps failing
  alerts; it never times out to `done`.
- **Database function.** The function that deletes the rows takes the user id and refuses unless an
  erasure request for that user is `running`, checked inside it, so a role with EXECUTE cannot use it to
  delete someone's secrets.
- **Logs.** The Vault stage logs counts and the request id only: path segments carry connector ids and
  names the user chose.
- **Keycloak, backups.** The Keycloak user is deleted last, after Postgres and Vault are clean, by a
  service account with `manage-users` only. Backup statement: backups made by `deploy/backup/backup.sh --max-age-days 30` are
  kept 30 days in the backup directory, then deleted (age by the time in the file name, #178); they are never restored
  without re-applying the erasures completed after the backup was made. The 30 days hold only where the operator runs
  that option (the daily cron example is in `deploy/backup/README.md`; nothing sets it up for them), only in `--out` on
  the server (copies moved elsewhere are the operator's to expire), and only while backups keep succeeding. An account
  erased today can therefore sit in a backup for up to 30 days, and longer in an off-server copy.
  Restore side (D4, #179): `deploy/backup/restore.sh` reads the host's erasure ledger and holds the proxy back
  (`erasure-guard`) while erasures are pending. The guard stops inbound users only: every other service does not wait
  for it (for example `task-scheduler`, `agent-runtime`, `agent-worker`, `channel-gateway`, `connector-runner`,
  `computer-runtime`, which wakes hibernated VMs with recorded programs, and `oauth-broker`, which refreshes restored
  tokens), so the operator must re-erase each store with `deploy/backup/reapply-erasures.sh` (one `--store` at a time) with only the data stores running (after
  `install.sh --render-realm`; the erasure worker is not built; [account-erasure-worker.md](account-erasure-worker.md) §1 proposes a service of its own for it), before
  starting the stack. Open follow-up: hold back every service except the data stores. The
  per-store scripts exist for every store; the Postgres one only re-opens the erasure request and the Postgres row deletes are not built (`deploy/backup/README.md`, "Erasures and restore").
- **Not read:** other writers under `users/` in Go or Python services (a grep of TS, Rust, SQL and shell
  found none), the `channel_*` columns beyond the migration, and the Vault init script beyond the policy
  wiring.

## Web app (slice 2, part 5)

A 403 with code `account_erasure_pending` is its own `ApiCode` and session phase (`erasure_pending`),
not `unknown`. The app then shows `ErasurePendingScreen` instead of the app: the notice, the end of
the grace period (from `GET /v1/account/erasure`; left out when that read fails) and two buttons.

- **Cancel deletion** calls `DELETE /v1/account/erasure`. When the sign-in is not fresh the API answers
  `step_up_required`; the app then starts the step-up redirect with `cancelErasure: true` in the
  carried state. On return the screen says to select Cancel deletion again (no request is sent
  without a click). A 404 (nothing pending any more) and a success both reload the session.
- **Sign out.**
- The screen uses only those two routes, which platform-api allows in `erasure_pending`; it opens no
  stream and loads no agents. Without the erasure client the screen has no cancel button.
- Nothing about the request is stored in the browser beyond the step-up state (`cancelErasure`).
