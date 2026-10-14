# memory-engine

`@magnet/memory-engine` is the Memory & Context Engine: a trusted service that builds the context for each model call (user profile plus top-k agent-private and team memories within a token budget), consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API; all queries are tenant-scoped (see the Memory & Context Engine section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4080 and, when `DATABASE_URL` is set, gRPC `platform.v1.MemoryContext`. Commands: `pnpm --filter @magnet/memory-engine dev | test | lint | typecheck | build | start`.

## RPC: `MemoryContext.BuildContext`

Request: `user_id`, `agent_id`, `thread_id` (all ULIDs, else `InvalidArgument`) and `max_turns` (default 20, capped at 50).

Under one `withUserContext(user_id)` transaction (RLS applies) it runs two parameterised queries:

- the last `max_turns` turns of the thread, returned oldest-first (`role`, `text`, `created_at` as ISO-8601 string);
- up to 20 `memory_item`s with `trust='trusted'` and scope `team`/`profile`, or `private` for the requesting `agent_id`, newest `updated_at` first (`kind`, `content`, `scope`).

## Config

| Variable                                         | Default | Notes                                                                             |
| ------------------------------------------------ | ------- | --------------------------------------------------------------------------------- |
| `PORT`                                           | 4080    | HTTP health port                                                                  |
| `GRPC_PORT`                                      | 4103    | gRPC port                                                                         |
| `DATABASE_URL`                                   | unset   | Postgres URL (dev login role `magnet_memory_engine`); gRPC is disabled when unset |
| `GRPC_TLS_CERT` / `GRPC_TLS_KEY` / `GRPC_TLS_CA` | unset   | mTLS; set all three or none                                                       |
| `LOG_LEVEL`                                      | `info`  |                                                                                   |
