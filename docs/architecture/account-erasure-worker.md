# Account erasure worker (E2 slice 3, #1430): design

Status: **design, mostly not built.** Built since: the RPC `EraseUserComputers` and the check it makes first (0341), the VM stage
functions in `services/agent-worker/src/computer/` that nothing calls yet, `computer.erasure_count`
(0343), and a first `registry.erasure_verify` (0346, 0347; see the note under the stage table). The
worker, the claim, the gate of §3 and `identity-admin` are not built.

The design itself added no code, migration or policy. Base: main `79a5a88e`
(slice 2 parts 1 to 5 merged: #1458, #1465, #1466, #1467). The deletion stages themselves are in
the infosec design for the E2 slice 2 erasure stages (§3.2, D2 in #1430; not part of this repository). This note fixes **who runs
them, how the worker is allowed to act, and what stops a bug or a stolen worker credential from
erasing the wrong account, from marking a half-erased account done, or from taking an account
over**. It answers infosec findings I2 on #1467 and B1 to B3, M1 to M3 on #1471, and F1 to F6 on
the first version of this note (infosec review of #1430, slice 3, round 2).

"Verified" below means read in the tree at `79a5a88e`. Nothing was compiled or run.

## 1. What runs, and what each part may hold

Two small services with their own identities. Neither holds the other's power.

| Part | Holds | Does not hold |
| --- | --- | --- |
| **`erasure-worker`** (new) | The DB role `account_erasure_job` (EXECUTE on definer functions only, §9), a short-lived Vault token with the `magnet-erasure-worker` policy (§5), the right to call oauth-broker `Revoke` (§6) | **Any Keycloak credential.** Any object-store credential. Any table grant |
| **`identity-admin`** (new, §7) | The Keycloak client secret `magnet-account-admin` (`manage-users`), the DB role `account_identity_job` (EXECUTE on four functions) | Any Vault role, any data-table grant, any other gRPC client, any inbound port |

- **Why a new service for the worker, not a loop inside computer-runtime or task-scheduler.** It
  needs EXECUTE on the erasure stage functions, `delete` on Vault `users/<uid>/` metadata (the
  #1467 policy) and an oauth-broker call. Giving those to an existing service widens that service's
  blast radius for every other request it serves. Its Vault token, DB login and Kubernetes service
  account can be revoked without touching another service (the 0027/0246 `NOLOGIN` role pattern,
  `INHERIT FALSE, SET TRUE`).
- **Why the Keycloak secret is not in the worker (infosec F1).** One compromised pod must not be
  able to both take over any account in the realm (`manage-users` can reset passwords and change
  e-mail addresses) and destroy every user's Vault keys. It is also not in agent-runtime (LLM and
  agent traffic make it the worst place for a realm-wide user-admin secret) and not in platform-api.
  See §7 and `account-erasure-keycloak.md`.
- **Objects.** The worker only records `computer.record_erasure_release` rows and waits for
  computer-runtime's sweep (restricted to the user) to empty the prefixes. It holds **no
  object-store credential**.

Open decision O1 (owner): new service versus a mode of an existing one. Everything below holds for
either; only the Helm and Compose wiring differ. `identity-admin` is a separate service in both
cases (§7).

## 2. Loop

Helm: a Kubernetes **CronJob**, every minute, `concurrencyPolicy: Forbid`,
`activeDeadlineSeconds: 1200` (20 minutes). The pod, and its service-account token, exist only
while there is work (infosec F4: a 60 s loop keeps a standing token). Compose: the same binary run
in a loop by a one-shot container with the same 20 minute deadline. `Forbid` is not a hard
guarantee, so the `claim_id` (§3) stays.

```
every run:
  req = registry.claim_erasure_request()     -- one request, never a batch of users; returns claim_id
  if none: exit
  for stage in stages_from(req.stage):       -- §4
      loop:
          r = stage_function(req.id, req.claim_id, cursor, batch)   -- user derived in SQL, §3
          if r.refused: stop, alert `account_erasure.stage_refused`
          if r.done: break
  exit
```

- **One request per claim.** A defect that loops cannot touch a second user in the same run.
- **The worker never holds a user id it did not get from the database**, and never passes one back
  as the thing that selects the victim. Stage functions take `(request_id, claim_id)`; the user is
  read from the locked row. The only place a user id reaches the worker is the Vault path, and §3.4
  pins how.
- **Never `done` on error.** The `attempts` cap (20) alerts and keeps the row `running`.
- **The stop is sticky (infosec F6).** When the worker stops for volume (§8, A1) or at the attempts
  cap it calls `registry.erasure_hold(request_id, claim_id, reason)`, which sets `held_reason`.
  `claim_erasure_request` skips held rows until an operator clears the column. Without it the
  lease would expire and the next claim would restart the counter, giving up to 20 × 200 deletes.

## 3. Claim, lease and gate

### 3.1 Columns and claim

New columns on `registry.erasure_request` (forward-only migration, additive): `claim_id public.ulid`,
`claimed_until timestamptz`, `held_reason text`, `erased_at timestamptz` and `kc_revoked_at
timestamptz` (set once by `erasure_identity_revoked`, §7; null until the session revoke is done).
No role other than the owner and the definers below can write them; `platform_api_erasure` gets no grant on them. All
time comparisons use `clock_timestamp()`, not `now()`.

`registry.claim_erasure_request()` (SECURITY DEFINER, owned by `registry_owner`, EXECUTE for
`account_erasure_job` only). It takes **no user id and no time argument**. It selects one row
`FOR UPDATE SKIP LOCKED`, taking the advisory key `account_erasure:<user>` that cancel already
takes, where:

```
held_reason IS NULL AND (
     (state = 'pending' AND grace_until <= clock_timestamp())
  OR (state = 'running' AND claimed_until < clock_timestamp()
      AND stage IS DISTINCT FROM 'identity_pending'))   -- waiting on identity-admin, §7
```

and in the same statement sets `state = 'running'`, a **new `claim_id`** (ULID), `claimed_until =
clock_timestamp() + 25 minutes`, `attempts = attempts + 1`, and returns `(request_id, claim_id,
stage, cursor)`. A `running` row whose lease is live is not claimable: the lease is in the WHERE
clause, not only in the row lock (infosec B3). The first claim of a `pending` row also copies the
Keycloak reference into `registry.erasure_identity_ref(request_id, oidc_issuer, oidc_subject)`
(infosec B2), inside the definer, so stage `user_deleted` can remove `registry."user"` without
losing the id that §7 needs.

**Lease length.** 25 minutes. It must stay greater than `token_max_ttl` (15 m) plus one batch, and
greater than the pod's `activeDeadlineSeconds` (20 m), so a stalled worker cannot come back after
the lease with a live token or a live pod. A test pins the three numbers against each other.

### 3.2 The claim check

`registry.erasure_gate(p_request_id ulid, p_claim_id ulid, p_stage text) RETURNS text` (the user id as
ULID text), SECURITY DEFINER, owned by `registry_owner`, EXECUTE for `account_erasure_job` only.
It locks the request row `FOR UPDATE` and returns the user id **only if all of** these hold, else
raises 42501 with no detail:

- `state = 'running'` and `held_reason IS NULL`;
- `grace_until <= clock_timestamp()`;
- **`claim_id = p_claim_id`** (the caller holds *this* claim, not just some live claim);
- `claimed_until > clock_timestamp()`;
- `stage` is the stage immediately before `p_stage` in the list of §4, or `p_stage` itself on a
  replay;
- the ULID in the row matches `^[0-9A-HJKMNP-TV-Z]{26}$` (the Vault path is built from it, §3.4).

Why `claim_id` (infosec F2): worker A stalls past `claimed_until`, worker B re-claims and gets a new
`claim_id`, worker A resumes. A live lease alone would let A pass and delete another batch; with
the `claim_id` A is refused. **Every stage function and every function that writes `stage`,
`cursor` or `attempts` takes `p_claim_id` and runs the same predicate first.** That includes every
Postgres delete batch, so a worker that lost its lease deletes nothing (W4).

### 3.3 When it is called

- Before the Vault stages and **again before every batch of at most 25 Vault deletes**: a lease
  that expired mid-stage, a re-claim or a request that left `running` stops the next batch.
  Nothing in Vault can ask the database, so this call is what ties a Vault delete to a claim.
- Inside every Postgres stage function, at the start of every batch.
- Never cached across batches. A refusal ends the stage and the run; the worker does not retry in
  the same run. The result is **not** a capability: it is a user id for this batch only.

### 3.4 Path discipline

The Vault path is `secret/metadata/users/<uid>/` plus what Vault lists under it.

- `<uid>` is the string the gate returned. The worker checks it against the ULID pattern again
  before use, so `..`, `/`, `+` or `*` can never be part of it.
- Listed names are checked against `^[^/*+]+/?$` per segment and refused if they are `.`, `..`
  or empty, before they are appended. A name that fails is counted, logged without the name and
  left in place (verification then keeps the request `running`).
- Only `list` and `delete` on `metadata/` are used (the #1467 policy). The worker never calls
  `data/`, so it cannot read a credential.

## 4. Stages, the inventory and who may set what

`stage` is the **last stage completed**, null before the first. It has a CHECK against this closed,
ordered list (and `registry.erasure_stage_rank(text)`). `state` is `pending` → `running` → `done`,
and `pending` → `cancelled` (user).

| # | Stage function (worker unless noted) | `stage` once complete | Covers (infosec §3.2) |
| - | --- | --- | --- |
| 1 | `recheck` | `rechecked` | Assert the derived status is `erasure_pending`; cancel any task or VM still running for the user; stop public shares from resolving (infosec A9). If work cannot be stopped, stay and alert |
| 2 | `secrets` (§6) | `secrets_done` | Provider revoke from DB references, then Vault delete and Vault re-list |
| 3 | `agents` | `agents_done` | Archive, E1 folder release, **`EraseUserComputers` (every VM of the user: per-agent VM disk, snapshot and archive, and the shared VM; see below) before `registry.purge_agent`**, then `registry.purge_agent`, `runtime.purge_agent_plans` / `purge_agent_work_items`, routines and schedules |
| 4 | `shared_files` | `files_done` | `computer.shared_file` rows and tombstones; erasure releases via `computer.record_erasure_release` |
| 5 | `objects` | `objects_done` | Releases for every key under `<user>/` and `shared/<user>/`; wait until computer-runtime's sweep lists both prefixes empty |
| 6 | `memory` | `memory_done` | The six `memory.*` tables, `index_state` last |
| 7 | `rows` | `rows_done` | Every other table of the inventory: rooms, API tokens, channel tables, model-gateway virtual keys (revoked at the provider where an RPC exists, O2), billing as legally allowed, and the rest of the map |
| 8 | `user_row` | `user_deleted` | In **one transaction**: `DELETE FROM registry."user"` (the three `AFTER DELETE` triggers and the `account_status` cascade run) **and** `INSERT registry.erased_identity(issuer, sha256(subject), erased_at, request_id)`. `ensure_user` refuses that pair (status `erased`, fail closed) until an operator clears it (infosec B2) |
| 9 | `caches` | `caches_waited` | Wait out the longest cache bound: 300 s (model-gateway `CACHE_TTL_MS`) plus margin. The gates cover the window because the status stays `erasure_pending` |
| 10 | `registry.erasure_verify(request_id, claim_id)` (**definer**) | `db_verified` | Counts the user's rows over the **whole inventory** (below) and checks no `policy.execution_token` of the user is usable. Sets the stage itself on zero; otherwise rewinds `stage` to before the earliest stage with a non-zero count and returns the counts |
| 11 | `vault_verify` | `vault_verified` | Re-list `users/<uid>/`: empty or 404 is the only success; a key left rewinds to `rechecked` so `secrets` runs again |
| 12 | `registry.erasure_handoff(request_id, claim_id)` (worker) | `identity_pending` | Only from `vault_verified`. Sets the stage and **releases the lease** (`claimed_until = clock_timestamp()`), then the run ends (§7). The worker never calls Keycloak |
| 13 | `identity-admin` (§7) | `identity_done` | Keycloak user deleted (404 is success) and read back as 404 |
| 14 | `registry.erasure_finish(request_id, claim_id)` (**definer**) | `state = 'done'` | Runs the verification again, itself (below) |

**Stage 10 as built so far (0346, 0347).** `registry.erasure_verify(p_request_id)` takes no `claim_id`,
counts only `computer.vm`, and returns `inventory_complete: false`. It never sets `db_verified`. When a
VM is left and the stage is at or past `agents_done`, it rewinds the stage to `secrets_done`.
`registry.erasure_stage_rank` (0347) gives the order of the stages, and the policy `verify_write` limits
`registry_owner` to updating a running request past its grace period. It does not make `registry_owner`
the only updater: `platform_api_erasure` keeps its own grant on `state` and `cancelled_at` (0310). EXECUTE is granted to
`registry_owner` only, so no service can call it yet.

**Stage 3, the VMs (`EraseUserComputers`).** computer-runtime has a gRPC `EraseUserComputers(user_id)`
(`proto/computer/v1/computer.proto`), built ahead of the worker so the stage has something to call.
It destroys **every** VM row of that user, the isolated ones and the **shared VM** (which no other
path destroys), through the driver's normal destroy (the VM's whole directory, its snapshot, and its
cold-tier archive and interrupted archives), and deletes the rows. The worker calls it once per
batch of stage 3 and repeats until `remaining` is 0:

- **Caller.** Only `spiffe://magnet.local/agent-worker` (`check_executor`, the identity the worker
  runs as: ASSUMPTION, an `erasure-worker` identity needs one constant changed there and in the
  README). Every other caller gets `PERMISSION_DENIED`.
- **Order: VMs before agents (infosec M1 on WP-4b).** Stage 3 calls `EraseUserComputers` **before**
  `registry.purge_agent` (which runs `DELETE FROM registry.agent`), and the worker must not call
  `purge_agent` for any agent of the user until a call has answered `remaining = 0`. The reason is
  row-level security: the `tenant_isolation` WITH CHECK on `computer.vm` (0028) lets a row of an
  isolated VM be written only while `agent_id IN (SELECT id FROM registry.agent WHERE owner_id =
  app.user_id)`, and the erase claims each VM (an UPDATE of `pending_op` and `version`) before it
  destroys it. Once the agent row is gone, that claim is refused by Postgres with an error that is not
  `vm_busy`, so the call fails (`INTERNAL`) on every retry, the VM's files stay on the host, and the
  stage can never reach `remaining = 0`. The shared VM is not affected (the WITH CHECK takes its
  `kind = 'shared'` arm). A Postgres test (`an_isolated_vm_cannot_be_erased_once_its_agent_row_is_gone`
  in `services/computer-runtime/tests/pg/vm/erase.rs`) deletes the agent row first and pins the failure, and erases in the
  right order. The worker treats `remaining > 0`, and any error, as not done.
- **Proof of an erasure request (infosec L1 on WP-4b).** The RPC takes only a `user_id`, so by
  itself any code running as `agent-worker` could destroy any user's VMs. Before it reads or
  destroys anything, computer-runtime asks Postgres, through the narrow read
  `computer.erasure_running(user_id)` (migration 0341, `SECURITY DEFINER`, EXECUTE for
  `computer_service` only, one boolean, no read of the request table), whether the user has a
  `registry.erasure_request` in state `running` whose `grace_until` has passed. The read runs under
  the user's own `app.user_id`, so another user's request is never visible. Any other answer (no
  request, `pending`, `cancelled`, `done`, or still inside the grace period) is `FAILED_PRECONDITION`
  `erasure_not_running`, and nothing is read further, claimed, destroyed or deleted. `pending` is
  refused on purpose: the user may still cancel it. This does not prove the caller holds the
  worker's current claim (`claim_id`, §3): that stays the worker's own gate. It narrows a wrong or
  forged `user_id` to a user whose erasure is already running. When the dedicated `erasure-worker`
  identity replaces the `agent-worker` ASSUMPTION, the RPC moves to that workload and this check
  stays.
- **Tenant bound.** The `user_id` is the only selector. Every query filters on it (the RPC reads
  rows with `app.user_id` set to it, under row-level security), and the delete is by row id and
  `user_id`. A test erases one user and asserts another user's rows, desktops, events and driver
  calls are untouched.
- **Cold tier down.** `UNAVAILABLE` with `cold_tier_unavailable`, and the VM it failed on is not
  touched: the destroy checks the tier before it removes anything. The worker keeps the stage open
  and retries; it must not skip the VM.
- **Verification.** The response carries `remaining`, the user's VM rows left. Stage 10
  (`erasure_verify`) must count `computer.vm` rows for the user as part of the inventory (§4.1), and
  stage 3 is complete only when a call answers `remaining = 0`. The rows are the only record that a
  VM's files exist, so a row count of 0 after a successful destroy is what "the files are gone"
  rests on; that the bytes are really gone from the host filesystem, and from backups, is checked
  live, not by this repository's tests.
- **Where it is built (#171).** `services/agent-worker/src/computer/erase-user-computers.ts`:
  `eraseUserComputersStage` calls the RPC until `remaining = 0` and returns `done: false` with a
  short reason on any error, on `cold_tier_unavailable`, on `erasure_not_running`, on `remaining > 0`
  with no progress and after 20 calls; `runAgentsStage` runs `purgeAgents` only after it is done.
  `services/agent-worker/src/computer/agents-stage.ts` (`createAgentsStage`, `createAgentsStageFor`)
  is the one call site that gives it the real runtime client and the purge: the function the stage
  table registers for stage 3. Nothing calls it yet. The worker loop, the claim and the gate of §3
  are not built, so no running process destroys a VM for an account erasure; the user id given to
  it must be the one the gate returned. Migration 0343 adds `computer.erasure_count(user_id)`, the
  `computer.vm` count that `registry.erasure_verify` already calls (EXECUTE for `computer_owner`, and
  since 0346 for `registry_owner`, which owns the verify function).
- **Not in the RPC.** Shared-file rows and objects (stages 4 and 5) and the agents' own folders
  are not touched by it.

Items from the infosec design that remain the slice 3 PR's job and are **not** redesigned here:
the scheduler allow-list (A7, a hard prerequisite: do not ship slice 3 before it), cross-user rooms
(A8), the `account.erasure_stage` audit events under a RESTRICTIVE insert policy for the job role,
and the stance that `event_log` stays append-only (infosec §3.4). The **e-mail notice** is not in
this design: if it is added it is an outbox row copied by a definer before stage 7, deleted on send,
and `done` must require it gone (design spec, #1430).

### 4.1 The inventory (infosec B1)

`verify` and `finish` do not count "the tables above". They count a **map** kept in the repo,
`db/erasure-inventory.yaml` (planned, not created yet): every table that holds data keyed to a user, by any key (below; about
240 migration files mention `user_id`) and every non-table store (buckets, Vault) maps to a stage,
or carries a written reason for being kept (`event_log`, `erasure_request`, `erased_identity`).
Each schema owner exposes `<schema>.erasure_count(p_user)` as a definer that sums the mapped
tables; `erasure_verify` and `erasure_finish` call them. A **CI check fails** when a migration adds
a table that the detector flags and that is not in the map.

**The detector (infosec G4).** `user_id` and `owner_id` alone miss tables that reach the user under
another key. A rough parse of the migrations found 127 tables, 118 with `user_id` or `owner_id`;
among the rest were `registry.agent_definition` (`agent_id`, `created_by`),
`registry.agent_notification_prefs` (`agent_id`), `registry.channel_link_code`
(`external_user_id`) and `registry."user"` itself (`username`). The parse was approximate, so these
are examples, not a complete list. The check therefore flags a table in `CREATE TABLE` or `ADD
COLUMN` that has either of these, over every schema:

- a column whose name is one of `user_id`, `owner_id`, `agent_id`, `owner_agent_id`, `created_by`,
  `external_user_id`, `username`, `email`, `oidc_subject`, or ends in `_user_id`;
- a foreign key (inline, table-level, or `ADD CONSTRAINT`, single or multi-line) to
  `registry."user"` or `registry.agent`, whatever the column is named.

Each flagged table must map to a stage or carry a reason, as above; a table only reachable through
`agent_id` is mapped as agent-scoped data, not skipped. The check runs on the parsed migration
sequence, so a column added by a later `ALTER TABLE` counts. Data classes the map must show, besides the
secret tables: agents, `computer.shared_file` and tombstones, MinIO prefixes, `memory.*`,
routines and schedules, rooms, API tokens, channel tables, `registry.agent_request` and
`registry."user"` / `account_status`.

### 4.2 Who may write what (infosec M3, F3)

- The worker role writes **no table**. It changes `stage`, `cursor` and `attempts` only through the
  stage functions of §3, each of which checks `claim_id` and lease. A trigger on
  `registry.erasure_request` (extending 0312, which covers `platform_api_erasure` only) refuses
  every write that sets:
  - `state = 'done'` unless `current_user = 'registry_owner'` **and** the transaction-local flag
    `app.erasure_finish` equals the row id, set only inside `erasure_finish`;
  - `stage = 'db_verified'` unless the same holds for `app.erasure_verify` and `erasure_verify`;
  - `stage = 'identity_done'` unless it holds for `app.erasure_identity` and the identity function
    of §7;
  - any other forward jump than the next stage of the list, or a rewind that is not made by a
    definer or by the worker's own stage function returning to an earlier stage.
- **The flags are a guard against bugs, not a proof of which function is running (infosec G2).**
  A custom setting such as `app.erasure_verify` can be set by any session, including
  `account_erasure_job` (`set_config(..., false)`), so a flag alone does not show that the named
  function is the one writing. Three rules close the gap:
  - **Clear on entry.** Every `registry_owner` definer that can write `stage` or `state` first
    clears all three flags (`set_config('app.erasure_finish', '', true)` and the other two), then
    sets only its own flag, only around its own UPDATE, and clears it again after. A flag preset
    by the caller is thereby discarded before any definer acts.
  - **No free target stage.** No job-callable function takes the target stage as an argument. The
    next stage is computed from the row (`erasure_stage_rank`). The gate's `p_stage` of §3.2 is an
    expected stage to compare with, never a value written.
  - **Alternative if the rules prove hard to keep.** Check `current_user` against one owner role
    per guarded transition (for example a separate `erasure_finish_owner`), which a session
    cannot forge by setting a GUC. The slice-3 PR picks one and records it.
- **`done` is reached only through `registry.erasure_finish(request_id, claim_id)`.** It checks
  the claim and lease, requires `stage = 'identity_done'`, **runs the inventory count itself**
  (§4.1), checks `registry."user"` is gone and `erased_identity` exists, and deletes the
  `erasure_identity_ref` row. If any count is above 0 it rewinds the stage (as `erasure_verify`)
  and returns the counts; it never sets `done`. On success it sets `state = 'done'`, `erased_at`
  and appends `account.erasure_completed` (request id only) in the same transaction.
- A bug that skips a stage, or a stolen worker role, therefore cannot lift the gate (0313 stops
  reporting `erasure_pending` at `done`) on a half-erased account, and the record cannot say
  "complete" when it is not.
- **What stays asserted, not proven by the database:** "Vault is empty" (stage 11, worker) and
  "Keycloak answers 404" (stage 13, `identity-admin`). The Vault audit alerts (§8) are the
  cross-check for the first; the identity service's read-back is the second.

## 5. Short-lived token (I2 b)

Vault cannot scope the #1467 policy to one user: it would need a templated policy bound to an
identity entity that carries the uid, and creating such an entity needs an issuer with identity
write power, which only moves the problem. The token is bounded **in time and in number of uses**:

| Property | Value | Why |
| --- | --- | --- |
| Policy | `magnet-erasure-worker` only (+ `default`) | List and delete metadata, nothing else (#1467). |
| Auth method | Helm: Kubernetes auth, role bound to the worker's service account and namespace; the projected service-account token has the Vault audience only. Compose: AppRole with `secret_id_num_uses=1` per login (O4) | No long-lived token on disk or in `.env`. ADR 0002 names both. |
| `token_ttl` | 5 m | One Vault stage is seconds. |
| `token_max_ttl` | 15 m | Renewal cannot extend it past one stage's window. |
| `token_num_uses` | 600 | A hard, Vault-side cap on calls. A user has tens of keys (#1467 inventory). |
| `orphan`, `renewable=false` | yes, no | No parent to outlive; no renewal loop to abuse. |
| Where it lives | worker memory only | Never a file, env var, log line or event payload. |
| Lifetime | one token per Vault stage (`secrets`, `vault_verify`); `auth/token/revoke-self` on every exit path | A crash leaves at most 5 m of validity. |

- The policy needs `update` on `auth/token/revoke-self` only if the Vault `default` policy does not
  already allow it. It does, so **no change to `erasure-worker.hcl`** is planned. The slice-3 PR
  must check this against the real Vault.
- Hitting `token_num_uses` stops the stage with the request left `running` and fires alert A1.

**What this bounds, and what it does not (infosec F4, M2).**

- A **stolen token** is bounded by the table: 5 minutes and 600 calls.
- A **compromised worker is not**. With Kubernetes auth the pod can log in again whenever it likes,
  and every login gives a new token with 600 uses. A compromised worker can metadata-delete the
  Vault keys of any user (the policy path is `users/+`) for as long as the pod runs. That is
  integrity and availability, not confidentiality (no `data/` read). It is bounded only by the
  **audit-log alerts** (§8, required), by the pod's lifetime (a CronJob with a 20 minute deadline,
  so only while there is work), and by the claim check, which is a second brake only for the
  honest code path: a compromised worker can skip its own call to the gate.
- **Recovery.** A metadata delete cannot be undone. The only recovery is restoring a Vault
  snapshot, then re-applying the completed erasures (E4 retention statement).
- Compose: `secret_id_num_uses=1` needs something that mints a new `secret_id` per login. That
  something is the standing credential. O4 must name it and where it lives.

## 6. The `secrets` stage

Runs first after `recheck`, before `agents` and `rows`: the rows hold the references
(`tools.oauth_connection.vault_ref`, `credential_handle`, model-gateway virtual key ids) the
provider revocation needs. Each step is idempotent and treats "not found" as done.

1. **Gate** (§3.2) → `uid`.
2. **Revoke at the provider, from the database references.** The connection ids come from a
   definer, `registry`-side `erasure_oauth_connections(request_id, claim_id)`, not from the worker.
   - OAuth: oauth-broker `OAuthFlow.Revoke` per connection (it removes the refresh record, the
     credential, then sets the status; verified in `services/oauth-broker/src/oauth.rs`). A
     provider without a revocation endpoint is counted (`revoke_unsupported`) and does not block
     (infosec I2, D2): step 3 destroys our copy either way.
   - **The broker's caller check must not simply gain the worker (infosec F5).** Today
     `check_caller` in `services/oauth-broker/src/grpc.rs` admits only `/platform-api`, and the
     same check guards `PutApiKey`, `DeleteCredential`, `StartAuthorization`,
     `CompleteAuthorization` and `Revoke`; the broker trusts the `user_id` in the request. Adding
     the worker's SPIFFE id there would let a compromised worker store or delete credentials of
     any user. The change is a **per-RPC allow-list**: `authorize(request, rpc)` admits
     `/platform-api` for every RPC and `/erasure-worker` for `OAuthFlow.Revoke` **only**. Tests:
     the worker identity gets `caller_not_allowed` on each of the other four RPCs; platform-api
     is unchanged; an unknown RPC is refused by default. A compromised worker can still revoke
     any user's connections (availability, not takeover), which the audit alerts and the broker's
     own logs show. Alternative, not chosen: route the revoke through platform-api behind a
     definer check that the request is `running` in stage `secrets`.
   - Model-gateway virtual keys: revoke at the provider through model-gateway. Whether such an RPC
     exists today is **not verified** (O2).
3. **Vault delete** (`secret/metadata/users/<uid>/`): list recursively, delete leaf metadata in
   batches of at most 25, call the gate before each batch (§3.3), count every delete (§8).
4. **Verify:** list `users/<uid>/` again (this is also repeated as stage 11). Empty or `404` is the
   only success; anything else keeps the stage open and the request `running`.
5. **Audit:** one system event `account.erasure_stage` `{request_id, stage:"secrets", deleted:<n>}`
   from the definer that advances the stage. No key name, path or user id in the payload or log.

The infosec inventory CI check is extended: every key family in the doc table of #1467 must be
covered by step 2 or step 3, and `vault-erasure-policy.test.ts` already pins the policy shape.

## 7. `identity-admin`: the only holder of the Keycloak secret (infosec M1, F1)

A small service with no Vault role, no data grant, no other gRPC client and no inbound port. It
holds the `magnet-account-admin` client secret and nothing that can reach user data. Details of
the calls, the realm client and the NetworkPolicy are in `account-erasure-keycloak.md`.

It does two things, both keyed by `request_id`:

- **Revoke at request time.** Polls `registry.erasure_identity_work()`, which lists
  `(request_id, action)` for requests in state `pending` or `running` whose `kc_revoked_at` is null
  (action `revoke`) and for requests at `stage = 'identity_pending'` (action `delete`). No user
  data and no subject in the list.
- **Delete at stage `identity_pending`.**

It reads the Keycloak id through `registry.erasure_identity_subject(request_id, action)`, a
definer that returns `(issuer, subject)` **only** for a request that is `pending` or `running`
(action `revoke`, read from `registry."user"` or the ref row) or at `identity_pending` (action
`delete`, from `registry.erasure_identity_ref`). It never takes a subject from an event payload or
from its own argument. After the call it executes one of:

- `registry.erasure_identity_revoked(request_id)`: sets `kc_revoked_at`;
- `registry.erasure_identity_deleted(request_id)`: after `DELETE` (204 or 404) **and** a read-back
  that answers 404, sets `stage = 'identity_done'`, only from `identity_pending`.

`account_identity_job` has EXECUTE on these four functions and nothing else. After
`identity_done` the next worker run re-claims the request at once (the lease was released at the
handoff; the claim predicate of §3.1 skips only `identity_pending`) and calls `erasure_finish`. A request at `identity_pending` for more than
15 minutes pages (A3).

Infra tests: the worker's pod spec, agent-runtime's and platform-api's mount **no** Keycloak client
secret; only `identity-admin` mounts or references the Secret `magnet-account-admin` (volumes,
`env`, `envFrom`, projected), checked over every rendered workload. This is a control on the
credential, not on network reachability: a NetworkPolicy cannot filter by URL path, and
`/admin/realms/...` is served on the same HTTP port that the allowed services already reach for
OIDC discovery (infosec G3; the KC note says the same). `manage-users` is acceptable only under this isolation; whether
Keycloak 26.8.2's fine-grained admin permissions can narrow it to logout and delete is **open**
(K3 in the Keycloak note), not accepted.

## 8. Alerts: required, from signals the worker does not control

A count the worker reports about itself is only as good as the worker. The independent signal is
**required**, not an operator option (infosec F4, M2):

1. **Vault audit device on.** The chart and `infra/vault/init.sh` enable it (file or socket,
   shipped to the alert system; access restricted because audit paths contain user ids). The slice
   fails its infra test if it is off. The alert rules ship **in the repo**, with a **fixture test**
   that runs each query against sample audit lines.
2. **A1, volume.** `delete` operations on `secret/metadata/users/` by the `erasure-worker` role,
   counted per token accessor **and** per role over a rolling 15 minutes across all accessors (a
   compromised worker that logs in again does not reset the count), above `max(200, 10 × the median
   of past requests)` and above 1000 an hour: page.
3. **A2, no request running.** Any such `delete` while no `registry.erasure_request` is `running`
   (checked against the table by the alerting job, which has its own read-only role, every minute).
4. **A4, logins.** Vault logins of the `erasure-worker` role in an hour above `2 × claims` in that
   hour (each claim logs in at most for `secrets` and `vault_verify`): page. This catches a pod
   that logs in again and again.
5. **A3, stuck.** A request `running` for more than 6 hours, `attempts` ≥ 5, a `held_reason`, or at
   `identity_pending` for more than 15 minutes: page (a stuck erasure keeps the user locked out).
6. **Worker side, second signal.** Counters `listed`, `deleted`, `refused`; the log line
   `account_erasure.vault_deletes` carries those only (no uid, no key). Above
   `VAULT_DELETE_ALERT_PER_REQUEST` (default 200) the worker **stops**, logs
   `account_erasure.vault_delete_volume` (`alert: true`) and calls `erasure_hold` (§2). At the end
   of a request it compares `deleted` with the count recorded by the stage event; a mismatch with
   `refused = 0` is `account_erasure.vault_count_mismatch`.

Rate bound on top: one request per run and at most 20 requests started per hour
(`account_erasure.rate_capped`), so a table full of `running` rows, planted or by a bug, cannot be
erased faster than a person can notice. Thresholds (O3) are starting values.

## 9. Roles, grants and row-level security (infosec B3, L1)

- **`account_erasure_job`** (NOLOGIN, granted to the worker's login `WITH INHERIT FALSE, SET TRUE`).
  **No table grant at all**, in particular none on `registry.erasure_request`: no INSERT, no
  UPDATE of `requested_at`, `grace_until`, `user_id` or of the timing columns. EXECUTE only on the
  functions of §3 and §4.
- **Row-level security.** `registry.erasure_request` has `FORCE ROW LEVEL SECURITY` with
  `tenant_isolation` on `app.user_id`, and 0313 gave `registry_owner` a SELECT-only policy
  (`status_read`). The definers run as `registry_owner` without `app.user_id`, so the migration
  adds one policy `erasure_job_write` for `registry_owner`: `FOR UPDATE` with `USING (state IN
  ('pending','running'))` and `WITH CHECK (state IN ('pending','running','done'))`, and nothing for
  INSERT or DELETE. `pending` is in the `WITH CHECK` because `erasure_identity_revoked` (§7) sets
  `kc_revoked_at` on a request that is still `pending` and stays `pending`; with the earlier
  check (`running`, `done`) that write failed for every request in its grace period, so
  `identity-admin` listed the row again at every poll and logged the user out every 30 s, which
  would block the sign-in that cancel needs (infosec G1). This is also a permissive policy for
  `registry_owner` as a whole: any `registry_owner` definer can update `pending` and `running`
  rows, and the §4.2 trigger is what narrows it. Without the policy every definer of this note
  would see no rows or fail its UPDATE. A DB test
  runs each function as `account_erasure_job` with `app.user_id` unset.
- **`account_identity_job`**: EXECUTE on the four functions of §7 only.
- **`platform_api_erasure`**: unchanged (0312 trigger); it executes none of the functions above.
- Tests pin the grants: `has_table_privilege` for SELECT, INSERT, UPDATE and DELETE on
  `registry.erasure_request` is false for both job roles; `claim_erasure_request` accepts no user id
  or time argument.

## 10. Abuse cases specific to the worker

- **W1. Worker told to erase user B while A is running.** Not possible by construction: functions
  take `(request_id, claim_id)`; the user is read from that locked row. A test calls every stage and
  the gate with a request id of another user's row, and with another request's `claim_id`, under
  `account_erasure_job` and expects the other user's data untouched.
- **W2. Replayed or stolen token, or a compromised worker.** A stolen token: 5 m, 600 uses, revoked
  on exit (§5). A compromised worker re-logs in: bounded only by the audit alerts A1, A2, A4 and
  the pod's lifetime (§5, §8). The two cases are different and are not conflated.
- **W3. Poisoned list output.** A key name with `..` or an encoded separator: refused by §3.4, the
  request stays `running`, the alert fires.
- **W4. Stale holder.** Cancel cannot arrive once the request is `running` (cancel is
  `WHERE state='pending'`). A worker that lost its lease **or its claim** (re-claimed by another
  run) is refused by the gate and by every stage function, so it deletes nothing more.
- **W5. Worker crash mid-stage.** Replays the batch: Vault delete of a missing key is success, the
  stage is idempotent, the token is dead within 5 m, and the lease expires after 25 m.
- **W6. Status forging.** `platform_api_erasure` is closed by 0312. The job's own grants are
  EXECUTE on functions only, and the trigger of §4.2 refuses `done`, `db_verified` and
  `identity_done` from anything but their one function.
- **W7. Takeover from the worker.** The worker holds no Keycloak credential (§1, §7): a compromised
  worker cannot reset a password or change an e-mail address.
- **W8. Resurrection.** `registry."user"` is deleted and `erased_identity` written in one
  transaction (stage 8); `ensure_user` refuses the pair; `finish` requires Keycloak 404. A
  surviving Keycloak user or a federated login gets `erased`, not a fresh empty account.
- **W9. Early `done`.** A bug or a stolen worker role skipping stages cannot set `done` (§4.2) and
  cannot make `erasure_finish` pass: it recounts the whole inventory itself.

## 11. Tests

The slice-3 PR writes `erasure-worker.db.test.ts` (integration suite, `*.db.test.ts`) from the table
below, one test per ID, failing first. The file does not exist yet. Tests that need the worker, the
claim, the gate, `erasure_finish`, `identity-admin` or `db/erasure-inventory.yaml` cannot be written
until those are built.
DB tests follow the `*-gate.test.ts` pattern (real Postgres, no mocks of the database). Numbers
follow infosec §5 where there is one.

| ID | Test | Infosec |
| --- | --- | --- |
| W-1 | Gate returns the user only for `running` + grace passed + live lease + matching `claim_id` + matching stage; refuses `pending`, `cancelled`, `done`, held, expired lease, wrong stage, with no row detail | I2 a, F2 |
| W-1b | After a re-claim, a gate call and every delete batch with the **previous** `claim_id` are refused; the old holder deletes nothing | F2, W4 |
| W-2 | Gate and stage functions as `platform_api_erasure`, `registry_service`, `computer_service`: `permission denied` | 14 |
| W-3 | Vault fake: no `delete` before a successful gate; a refusal between two batches stops the next batch | I2 a |
| W-4 | Vault fake: login asks ttl 5 m, max ttl 15 m, `num_uses` 600, non-renewable; `revoke-self` on success, error and refusal; the token never appears in a log line or event | I2 b |
| W-5 | Path discipline: non-ULID uid and names `..`, `.`, `a/../b`, `%2e%2e`, empty are refused; no delete is issued | W3 |
| W-6 | More than 200 deletes stops the stage, logs `account_erasure.vault_delete_volume` once, and the request is **held**: the next claim skips it until `held_reason` is cleared | F6 |
| W-7 | Rate cap: with 21 due requests, 20 start in an hour | §8 |
| W-8 | Other user B's Vault fake keys are untouched after A's `secrets` stage | 26 |
| W-9 | Replay after a crash between batches ends with an empty listing and one `account.erasure_stage` per completed batch | 23 |
| W-10 | A key that cannot be deleted keeps the request `running`; `done` is never written on error | 24 |
| W-11 | The #1467 policy file is unchanged by slice 3 | I2 |
| W-12 | `done` cannot be set by the job role, by `platform_api_erasure`, or by a direct UPDATE by the owner outside `erasure_finish`; `stage = 'db_verified'` and `'identity_done'` likewise. **With each of the three flags preset in the session, every other job-callable function is refused when it tries to write that stage or `done`, and each definer has cleared the flags on entry** | M3, G2 |
| W-13 | **The job role cannot set `done` while a user row remains** (rows in each data class of §4.1, not only secret tables); `erasure_finish` returns counts, rewinds and sets nothing | M3, B1 |
| W-14 | (Not built.) The CI check fails when a migration adds a table that is not in `db/erasure-inventory.yaml` and that is flagged by the §4.1 detector. **One fixture per key kind**, each failing alone: `user_id`, `owner_id`, `agent_id`, `owner_agent_id`, a `*_user_id` column, `created_by`, `external_user_id`, `username`, `email`, `oidc_subject`, a foreign key to `registry."user"` under an unrelated column name, one to `registry.agent`, a multi-line `ADD CONSTRAINT` foreign key, and a column added by `ALTER TABLE`. A table with no such key passes | B1, G4 |
| W-15 | Stage 8 deletes `registry."user"` and writes `erased_identity` in one transaction; `ensure_user` refuses the pair; the Keycloak id is still readable by `identity-admin` after the user row is gone | B2 |
| W-16 | `account_erasure_job` and `account_identity_job` have no privilege on `registry.erasure_request`; every function works as the job role with `app.user_id` unset (RLS policy `erasure_job_write`) | B3, L1 |
| W-17 | `claim_erasure_request` accepts no user id or time argument; it skips a `running` row with a live lease, a held row and a row at `identity_pending`; lease 25 m > token max 15 m + batch and > pod deadline 20 m | B3, F2 |
| W-18 | The worker pod, agent-runtime and platform-api mount no Keycloak client secret; only `identity-admin` mounts or references the Secret `magnet-account-admin`, over every rendered workload (a credential check, not an admin-API reachability claim) | F1, G3 |
| W-19 | `erasure_identity_subject` returns a subject only for `pending`/`running` (revoke) or `identity_pending` (delete), never for `done`, `cancelled` or another request. **`erasure_identity_revoked` on a `pending` request sets `kc_revoked_at` once, leaves it `pending`, and the next `erasure_identity_work()` does not list it** (run as `account_identity_job` with RLS on) | F1, G1 |
| W-20 | oauth-broker: the worker identity may call `Revoke` and gets `caller_not_allowed` on `PutApiKey`, `DeleteCredential`, `StartAuthorization`, `CompleteAuthorization`; platform-api is unchanged | F5 |
| W-21 | Vault audit alerts A1, A2, A4 run against fixture audit lines; the audit device is enabled in the chart and `init.sh` | F4, M2 |

Mutation checks the reviewer runs: remove the claim check from one Postgres batch → W-1b fails;
drop the recount in `erasure_finish` → W-13 fails; drop `erasure_job_write` → W-16 fails; add the
worker to `check_caller` for every RPC → W-20 fails; raise `num_uses` to unlimited → W-4 fails;
drop the ULID check → W-5 fails.

## 12. Open decisions (owner)

- **O1.** New service or a mode of an existing one for the worker (§1). Default: new service.
- **O2.** Model-gateway virtual-key revocation at the provider: does an RPC exist, or does it need
  adding in slice 3? (Not verified.)
- **O3.** Thresholds in §8 (200 per request, 20 requests per hour, 1000 deletes per hour).
- **O4.** Compose: AppRole with `secret_id_num_uses=1` versus a per-run token minted by `init.sh`.
  Either way, say what mints the `secret_id` and where it lives: it is the standing credential.
- **O5.** The name and form of `identity-admin` (Deployment polling every 30 s is assumed so the
  session revoke is prompt; a CronJob would delay it by a minute).
- **O6.** `disable_recheck` (infosec I1 of #1471: cancel running tasks and VMs and re-issue the
  Keycloak logout at claim). **Half placed, half open.** Stage 1 (`recheck`) already cancels
  tasks and VMs and stops public shares at claim. The logout is **not** re-issued: `kc_revoked_at`
  is set once at request time, and a session the user opens during the 14-day grace period (needed
  to cancel) would live until stage 13 deletes the Keycloak user. Default proposal: the first claim
  of a `pending` row (§3.1, inside the claim definer) resets `kc_revoked_at` to null, so
  `identity-admin` lists the row again once and revokes again. Owner: the slice-3 PR author
  decides with the design owner; if it is declined, record it as accepted risk here. Not built
  and not tested by this note.

Closed here: K1 of the Keycloak note (the secret is in `identity-admin`, neither in the worker, nor
in agent-runtime, nor in platform-api); D1 of #1471 (CronJob); D2 (a failed provider revoke alerts
and does not block `done`); D4 of #1471 (the Vault audit device is read, required).

## Not verified

- Nothing was compiled or run; the skeleton file was not type-checked or linted here.
- That Vault's `default` policy allows `auth/token/revoke-self` in the pinned Vault version, and
  that `token_num_uses` counts list calls the way §5 assumes. The PR must test both against a real
  Vault.
- Whether Kubernetes auth is enabled in the Helm chart's Vault (ADR 0002 names it as future work;
  `grep` found no `auth enable` in the tree).
- That the Vault audit device can be enabled by the chart as §8 assumes.
- That model-gateway has a provider-key revoke RPC (O2).
- Which table holds the data of each class in §4.1: the inventory map is the first task of the
  build slice, and the stage text above is a list of classes, not of tables.
- That the owner roles can insert the `account.erasure_stage` events (the event-log insert policy
  for the stage definers).
- The thresholds in §8 against a real user's key count.
