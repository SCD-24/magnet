# memory-engine

`@magnet/memory-engine` is the Memory & Context Engine: a trusted service that builds the context for each model call (user profile plus top-k agent-private and team memories within a token budget), consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API; all queries are tenant-scoped (see the Memory & Context Engine section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4080 and, when `DATABASE_URL` is set, gRPC `platform.v1.MemoryContext`. Commands: `pnpm --filter @magnet/memory-engine dev | test | lint | typecheck | build | start`.

## RPC: `MemoryContext.BuildContext`

Request: `user_id`, `agent_id`, `thread_id` (all ULIDs, else `InvalidArgument`) and `max_turns` (default 20, capped at 50).

Under one `withUserContext(user_id)` transaction (RLS applies) it runs two parameterised queries:

- the last `max_turns` turns of the thread, returned oldest-first (`role`, `text`, `created_at` as ISO-8601 string);
- up to 20 `memory_item`s with `trust='trusted'` and scope `team`/`profile`, or `private` for the requesting `agent_id`, newest `updated_at` first (`kind`, `content`, `scope`).

## RPC: `MemoryAdmin` (platform-api only)

Lets a user list, add, edit and delete the private memories of one of their agents (`platform.v1.MemoryAdmin` in `proto/platform/v1/memory.proto`). Every handler calls `requireCaller` and accepts only the `platform-api` SPIFFE id (`PermissionDenied` otherwise; without a peer id it is denied unless `MAGNET_INSECURE_DEV_AUTH=1` is set (dev Compose, tests and, until mTLS is wired (#422), non-production Helm overlays)). platform-api checks agent ownership against the registry first, because memory-engine cannot see the registry. All queries run in a `withUserContext(user_id)` transaction, as the dev login `magnet_memory_engine`, which inherits `memory_engine_writer` (`SELECT, INSERT, UPDATE, DELETE` on `memory.memory_item`, migration `0047_memory_admin.sql`); the `tenant_isolation` policy has an explicit `WITH CHECK`, so a write can never carry another tenant's `user_id`.

| RPC            | Behaviour                                                                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ListMemories` | `user_id`, `agent_id`, `page_size` (default 50, max 100), `page_token`. Rows with `scope='private'` and that `agent_id`, trusted and untrusted, newest `updated_at` first; `next_page_token` is empty on the last page.                         |
| `CreateMemory` | `user_id`, `agent_id`, `kind`, `content`. Stores `trust='trusted'`, `source='user'`, `confidence=1.0`, `version=1`. The 201st private item of an agent is `ResourceExhausted` `memory_limit_reached` (200 max, counted under a per-agent lock). |
| `UpdateMemory` | `user_id`, `memory_id`, `expected_version`, optional `kind` / `content`, optional `agent_id` scope. Bumps `version` and `updated_at`. A stale version is `Aborted` `version_conflict` carrying the current `MemoryRecord` as an error detail.   |
| `DeleteMemory` | `user_id`, `memory_id`, optional `agent_id` scope. Returns `{}`.                                                                                                                                                                                |

Validation is `InvalidArgument`: ids must be ULIDs, `kind` one of `profile`, `preference`, `fact`, `goal`, `experience`, `project`, `content` 1 to 2000 characters (no NUL), `expected_version` at least 1. A missing row, another tenant's row, or a row of another agent when `agent_id` is given is `NotFound`. Content is stored byte for byte; escaping happens at prompt build. `BuildContext` is unchanged and still recalls only trusted items, so an untrusted row is listed (with `trust: "untrusted"`) but never recalled.

## Config

| Variable                                         | Default | Notes                                                                             |
| ------------------------------------------------ | ------- | --------------------------------------------------------------------------------- |
| `PORT`                                           | 4080    | HTTP health port                                                                  |
| `GRPC_PORT`                                      | 4103    | gRPC port                                                                         |
| `DATABASE_URL`                                   | unset   | Postgres URL (dev login role `magnet_memory_engine`); gRPC is disabled when unset |
| `GRPC_TLS_CERT` / `GRPC_TLS_KEY` / `GRPC_TLS_CA` | unset   | mTLS; set all three or none                                                       |
| `LOG_LEVEL`                                      | `info`  |                                                                                   |
