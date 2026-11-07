# memory-engine

`@magnet/memory-engine` is the Memory & Context Engine: a trusted service that builds the context for each model call (user profile plus top-k agent-private and team memories within a token budget), consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API; all queries are tenant-scoped (see the Memory & Context Engine section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4080 and, when `DATABASE_URL` is set, gRPC `platform.v1.MemoryContext`. Commands: `pnpm --filter @magnet/memory-engine dev | test | lint | typecheck | build | start`.

## RPC: `MemoryContext.BuildContext`

Request: `user_id`, `agent_id`, `thread_id` (all ULIDs, else `InvalidArgument`) and `max_turns` (default 20, capped at 50).

Under one `withUserContext(user_id)` transaction (RLS applies) it runs two parameterised queries:

- the last `max_turns` turns of the thread, returned oldest-first (`role`, `text`, `created_at` as ISO-8601 string);
- up to 20 `memory_item`s with `trust='trusted'` and scope `team`/`profile`, or `private` for the requesting `agent_id`, newest `updated_at` first (`kind`, `content`, `scope`).

## RPC: `MemoryAdmin` (platform-api only)

Lets a user list, add, edit and delete the private memories of one of their agents (`platform.v1.MemoryAdmin` in `proto/platform/v1/memory.proto`). Every handler calls `requireCaller` and accepts only the `platform-api` SPIFFE id (`PermissionDenied` otherwise; without a peer id it is denied unless `MAGNET_INSECURE_DEV_AUTH=1` is set (dev Compose and tests only)). platform-api checks agent ownership against the registry first, because memory-engine cannot see the registry. All queries run in a `withUserContext(user_id)` transaction, as the dev login `magnet_memory_engine`, which inherits `memory_engine_writer` (`SELECT, INSERT, UPDATE, DELETE` on `memory.memory_item`, migration `0047_memory_admin.sql`); the `tenant_isolation` policy has an explicit `WITH CHECK`, so a write can never carry another tenant's `user_id`.

| RPC            | Behaviour                                                                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ListMemories` | `user_id`, `agent_id`, `page_size` (default 50, max 100), `page_token`. Rows with `scope='private'` and that `agent_id`, trusted and untrusted, newest `updated_at` first; `next_page_token` is empty on the last page.                         |
| `CreateMemory` | `user_id`, `agent_id`, `kind`, `content`. Stores `trust='trusted'`, `source='user'`, `confidence=1.0`, `version=1`. The 201st private item of an agent is `ResourceExhausted` `memory_limit_reached` (200 max, counted under a per-agent lock). |
| `UpdateMemory` | `user_id`, `memory_id`, `expected_version`, optional `kind` / `content`, optional `agent_id` scope. Bumps `version` and `updated_at`. A stale version is `Aborted` `version_conflict` carrying the current `MemoryRecord` as an error detail.   |
| `DeleteMemory` | `user_id`, `memory_id`, optional `agent_id` scope. Returns `{}`.                                                                                                                                                                                |

Validation is `InvalidArgument`: ids must be ULIDs, `kind` one of `profile`, `preference`, `fact`, `goal`, `experience`, `project`, `content` 1 to 2000 characters (no NUL), `expected_version` at least 1. A missing row, another tenant's row, or a row of another agent when `agent_id` is given is `NotFound`. Content is stored byte for byte; escaping happens at prompt build. `BuildContext` is unchanged and still recalls only trusted items, so an untrusted row is listed (with `trust: "untrusted"`) but never recalled.

## Brain job (shadow)

An offline job in `src/brain/` (`job.ts`, `shadow.ts`, `loop.ts`) learns per-user lessons from recorded `tool.outcome` events (migration `0115_brain.sql`). It serves nothing to agents and adds no RPC. When `DATABASE_URL` is set it starts after the gRPC server, runs one `BRAIN_JOB_INTERVAL_MS` after start and then one interval after each run ends (runs never overlap), and stops first on shutdown.

Each run enumerates users with any mode other than `off` (`brain.list_enabled_users`, as `brain_writer`). Each user then runs in one `withUserContext(user_id)` transaction, so RLS applies, under a per-user advisory lock:

1. As `brain_writer`: read the modes (an agent's own `brain.setting` row, else the user default, else `off`) and `brain.job_state`.
2. `SET LOCAL ROLE memory_engine_reader`: read the user's `tool.outcome` events from the last 90 days (and since `learn_from`), newest 50,000 at most. The `brain_reader_event_types` policy limits this role to five event types.
3. `SET LOCAL ROLE brain_writer` (it has no SELECT on `event_log`): drop events of agents in mode `off`, rebuild `brain.base_rate`, merge candidates into `brain.lesson` / `brain.lesson_evidence`, and archive lessons that have gone unused. Only derived columns are updated, under a `version` check. Pins, edits and tombstones are never overwritten, and a deleted lesson is never learned again.
4. Shadow replay. For outcomes of agents in mode `shadow` that are new since the cursor (with the 10 s ULID lookback), it records in `brain.served` (`mode = 'shadow'`, `served_at` = time of the call) what would have been served. Before a call: strong lessons for the exact call shape, once per call kind per task. After an error: active or strong lessons for the shape and error class. At most 2 per block, ranked by worked minus failed, then recency. A lesson is never logged twice in a task, nor in a task it was learned from. A lesson learned only from tainted outcomes counts only for a tainted call, unless it is pinned.
5. Advance `brain.job_state.last_event_id`.

A user that fails is logged (`brain.job.user_failed`) and rolled back, and the other users still run. The job is a rebuild from the event log: running it again over the same events changes nothing.

## Config

| Variable                                         | Default | Notes                                                                             |
| ------------------------------------------------ | ------- | --------------------------------------------------------------------------------- |
| `PORT`                                           | 4080    | HTTP health port                                                                  |
| `GRPC_PORT`                                      | 4103    | gRPC port                                                                         |
| `DATABASE_URL`                                   | unset   | Postgres URL (dev login role `magnet_memory_engine`); gRPC is disabled when unset |
| `GRPC_TLS_CERT` / `GRPC_TLS_KEY` / `GRPC_TLS_CA` | unset   | mTLS; set all three or none                                                       |
| `LOG_LEVEL`                                      | `info`  |                                                                                   |
| `BRAIN_JOB_INTERVAL_MS`                          | 3600000 | Pause between brain job runs; `0` disables the loop                               |
