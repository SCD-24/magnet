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
| agent-registry    | 4060 (gRPC 4101) |
| tool-mcp-registry | 4070             |
| memory-engine     | 4080 (gRPC 4103) |
| model-gateway     | 4090 (gRPC 4102) |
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

## Run the message path locally

1. Start the dev stack and migrate: copy `.env.example` to `.env`, fill it in, then `pnpm infra:up` and `pnpm db:migrate` (needs `DATABASE_URL`, see Database migrations).
2. Seed the model key in Vault: `vault kv put secret/llm/anthropic api_key=sk-ant-...`; optionally `vault kv put secret/llm/openai api_key=...` and `vault kv put secret/llm/openrouter api_key=...` for those providers (see `services/model-gateway/README.md`).
3. Start each service and the web app in its own shell with `pnpm --filter @magnet/<name> dev`, in the order below. `.env` is not loaded automatically: run `set -a; . ./.env; set +a` in each shell first. Every service reads its database URL from `DATABASE_URL`, so map the per-service key from `.env.example` when starting it, e.g. `DATABASE_URL=$EVENT_INGESTION_DATABASE_URL pnpm --filter @magnet/event-ingestion dev`. Env each service reads:
   - agent-registry: `DATABASE_URL` (from `AGENT_REGISTRY_DATABASE_URL`), `PORT` (4060), `GRPC_PORT` (4101).
   - model-gateway: `VAULT_ADDR`, `VAULT_TOKEN`, `ANTHROPIC_SECRET_PATH`, `OPENAI_SECRET_PATH`, `OPENROUTER_SECRET_PATH`, `OPENROUTER_BASE_URL`, `MODEL_FRONTIER`, `MODEL_CHEAP`, `MODEL_ALLOWLIST`, `ANTHROPIC_CACHE_TTL`, `PORT` (4090), `GRPC_PORT` (4102).
   - memory-engine: `DATABASE_URL` (from `MEMORY_ENGINE_DATABASE_URL`), `PORT` (4080), `GRPC_PORT` (4103).
   - event-ingestion: `DATABASE_URL` (from `EVENT_INGESTION_DATABASE_URL`), `OIDC_ISSUER`, `OIDC_AUDIENCE`, `REGISTRY_URL`, `WEB_ORIGIN`, `PORT` (4010).
   - platform-api: `DATABASE_URL` (from `PLATFORM_API_DATABASE_URL`), `OIDC_ISSUER`, `OIDC_AUDIENCE`, `REGISTRY_URL`, `WEB_ORIGIN`, `PORT` (4000).
   - agent-runtime: `DATABASE_URL` (from `RUNTIME_DATABASE_URL`), `REGISTRY_URL`, `MEMORY_ENGINE_URL`, `TEMPORAL_ADDRESS` (default `localhost:7233`), `TEMPORAL_NAMESPACE`, `PORT` (4030).
   - agent-worker: `DATABASE_URL` (from `AGENT_WORKER_DATABASE_URL`), `MODEL_GATEWAY_URL`, `TEMPORAL_ADDRESS` (default `localhost:7233`), `TEMPORAL_NAMESPACE`, `PORT` (4040).
   - web (`@magnet/web-app`): `VITE_OIDC_ISSUER`, `VITE_OIDC_CLIENT_ID`, `VITE_PLATFORM_API_URL`, `VITE_PLATFORM_WS_URL`, `VITE_EVENT_INGESTION_URL`, read at dev/build start from the environment or `apps/web-app/.env.local`.

   Example values: `OIDC_ISSUER=http://localhost:8080/realms/magnet`, `OIDC_AUDIENCE=magnet-api` (the audience mapper in `infra/keycloak/magnet-realm.json`), `WEB_ORIGIN=http://localhost:5173`, `REGISTRY_URL`, `MEMORY_ENGINE_URL` and `MODEL_GATEWAY_URL` = the plaintext HTTP/2 (h2c) gRPC base URLs of those services, `REGISTRY_URL=http://localhost:4101`, `MEMORY_ENGINE_URL=http://localhost:4103`, `MODEL_GATEWAY_URL=http://localhost:4102` (the default `GRPC_PORT` of each service; use `http://`, `https://` is only for mTLS), `VITE_OIDC_ISSUER=http://localhost:8080/realms/magnet`, `VITE_OIDC_CLIENT_ID=magnet-web`, `VITE_PLATFORM_API_URL=http://localhost:4000`, `VITE_PLATFORM_WS_URL=ws://localhost:4000`, `VITE_EVENT_INGESTION_URL=http://localhost:4010`.

4. Open the web app at http://localhost:5173 and use **Sign in**, then Register a user in Keycloak (realm `magnet`, client `magnet-web`, self-registration enabled). The first login provisions the user.
5. Seed an agent for that user. `DATABASE_URL` must be a role that may `SET ROLE registry_owner`, i.e. the migrator URL used for `pnpm db:migrate` (the `DATABASE_URL` in `.env`, not a per-service one): `pnpm --filter @magnet/agent-registry seed:agent --username <u> --suffix <s>`.
6. Reload the app, pick the agent and send a message.

   Step-up auth: the `magnet` realm maps `acr` values `basic` (LoA 1) and `stepup` (LoA 2) via `acr.loa.map`. A normal login (password) yields `acr` `1`/`basic` and no WebAuthn prompt. Starting the authorization request with `acr_values=stepup` forces WebAuthn re-authentication (max age 300 s) and the access token then carries `acr=stepup` and a fresh `auth_time`. A user without a credential is asked to enrol one via the `webauthn-register` required action on that first step-up (or in the Keycloak account console). The guard's `STEP_UP_ACR` default `stepup` must equal this value.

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
