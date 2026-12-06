# Account erasure (E2, #1430)

Status: **slice 1 only.** A user can file and cancel an erasure request. **Nothing is deleted,
disabled or revoked yet**: the request is a row, and no job reads it. Later slices hang off it.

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
alert `account_erasure.vm_pause_failed` (`userId`, `agentId`, the Connect code name or `vm_starting`;
never the error message), goes on to the user's other agents and completes the event. The VM is
not retried by this subscriber: it stays up until the idle loop pauses it or an operator acts on the
alert. The task cancels run first and are unaffected. A database error reading the agents still
throws and the event is retried like any database error. The 60 s `Sleep` deadline bounds one call,
so a user with many agents on slow VMs can take that long per agent.

## Not in this slice

- Revoking sessions and tokens, archiving agents (slice 2).
- The email notice (slice 2).
- The rest of the login block (slice 2, later parts): session revoke (Keycloak) is not wired yet; the web app does not know `account_erasure_pending` yet (it shows its generic error).
- The erasure job and its stages (slice 3 and later).
- UI.
