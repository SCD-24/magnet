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
| `apps/`         | Frontend apps (arrives in a later wave)       |
| `packages/`     | Shared TypeScript packages                    |
| `crates/`       | Rust services (arrives in a later wave)       |
| `proto/`        | Protobuf contracts (arrives in a later wave)  |
| `db/migrations` | Postgres migrations (arrives in a later wave) |
| `infra/`        | Dev infrastructure (arrives in a later wave)  |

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

To be filled in a later wave.

## Database migrations

To be filled in a later wave.

## Rust services

To be filled in a later wave.

## Protobuf contract

To be filled in a later wave.

## Documentation

See [docs/](docs/).
