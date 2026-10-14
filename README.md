# Magnet

Magnet is a multi-agent platform: users run agents that act through sandboxed VMs, governed by a separate policy service and backed by durable workflows, memory and an event log. See [docs/architecture/overview.md](docs/architecture/overview.md) for the full architecture.

## Prerequisites

- Node 22 and pnpm 9
- Rust stable
- Docker (optional)

## Repo layout

| Path            | Contents                                      |
| --------------- | --------------------------------------------- |
| `services/`     | TypeScript backend services                   |
| `apps/`         | Frontend apps (`web-app` PWA)                 |
| `packages/`     | Shared TypeScript packages                    |
| `crates/`       | Shared Rust crates (guard-proto, service-kit) |
| `proto/`        | Protobuf contracts (`guard.v1`)               |
| `db/migrations` | Postgres migrations                           |
| `infra/`        | Dev infrastructure configs and compose test   |

## Ports

| Service           | Port             |
| ----------------- | ---------------- |
| platform-api      | 4000             |
| event-ingestion   | 4010             |
| channel-gateway   | 4020             |
| agent-runtime     | 4030             |
| agent-worker      | 4040             |
| task-scheduler    | 4050             |
| agent-registry    | 4060             |
| tool-mcp-registry | 4070             |
| memory-engine     | 4080             |
| model-gateway     | 4090             |
| connector-runner  | 4100             |
| policy-guard      | 4200 (gRPC 4201) |
| egress-proxy      | 4210 (gRPC 4211) |
| oauth-broker      | 4220             |
| vm-daemon         | 4230             |
| web-app           | 5173             |

## Commands

```sh
pnpm install
pnpm lint
pnpm test
pnpm --filter @magnet/platform-api dev
```

## Adding a service

Copy `services/platform-api` to `services/<name>`, rename the package in `package.json`, change the service name in `src/main.ts` and the default port in `src/config.ts`, then run `pnpm install`.

## Dev infrastructure

`docker-compose.yml` runs the dev-only stack: Postgres with pgvector, Temporal with its UI, Keycloak, Vault (dev mode), MinIO, and the SPIRE server and agent. Copy `.env.example` to `.env`, fill in every value, then run `pnpm infra:up`. Stop it with `pnpm infra:down`. Postgres creates the `temporal`, `temporal_visibility`, `keycloak` and `magnet` databases on first start via `infra/postgres/init`. The SPIRE agent needs a join token: follow the bootstrap steps in the header of `docker-compose.yml`. `pnpm --filter @magnet/infra test` checks the compose file statically: pinned tags, no literal secrets, and every variable listed in `.env.example`.

## Database migrations

SQL migrations live in `db/migrations` and are applied in lexical order by `@magnet/db`. Each one runs in its own transaction and is recorded in `public.schema_migrations`. Set `DATABASE_URL` (locally `postgres://magnet:<MAGNET_DB_PASSWORD>@localhost:5432/magnet`; the `magnet` role is created by `infra/postgres/init`), then run `pnpm db:migrate`. Each schema is owned by a NOLOGIN role. Login roles and passwords are provisioned by deployment, never in SQL. Tenant tables use forced row-level security keyed on `current_setting('app.user_id')`. The `@magnet/db` integration tests run only when `DATABASE_URL` is set.

## Rust services

The Cargo workspace (`Cargo.toml`) holds `crates/guard-proto`, `crates/service-kit` and four services under `services/`: `policy-guard`, `egress-proxy`, `oauth-broker` and `vm-daemon`. Each service reads `PORT`, `GRPC_PORT` and `LOG_LEVEL` from env. Run one with `cargo run -p policy-guard`. `pnpm lint` runs `cargo fmt --check` and `cargo clippy -D warnings`. `pnpm test` runs `cargo test --workspace`.

## Protobuf contract

`proto/guard/v1` defines the Policy Guard contract: the `PolicyGuard` and `KeyDistribution` services and `DelegationStartInput`. It is linted by `buf lint` as part of `pnpm lint`. TypeScript code is generated into `packages/guard-proto/src/gen` and committed. Regenerate it with `pnpm proto:gen` after editing a `.proto`. Rust code is generated at build time by `crates/guard-proto/build.rs`.

## Documentation

See [docs/](docs/).
