# Testing

GitHub Actions runs the workflows described [below](#ci-workflows). `deploy.yml` is disabled in the
repository's Actions settings, although the file still has a push trigger. Merges still need the local
gate, with one exception (see [merge gate](conventions/merge-gate.md#when-the-gate-cannot-run)).

## Integration tests

Before merging, run the whole local gate with `pnpm gate --pr <n>` and verify it with
`pnpm gate:verify <n> --head <reviewed-sha>`. See [merge gate](conventions/merge-gate.md).

### Run them locally

The steps are in the README: [Integration tests](../README.md#integration-tests).

They need the Rust toolchain. The first run downloads the Temporal test server. Set
`TEMPORAL_TEST_SERVER_DIR` to reuse a directory. The runner sets `REQUIRE_INTEGRATION_SERVICES=1`, so
nothing skips silently.

`pnpm test:integration` runs two parts, the Vitest suites and the Rust targets. To run only one, set
`INTEGRATION_PART=vitest` or `INTEGRATION_PART=rust`.

A test that must see real server timing (not the time-skipping test server) runs against a local
Temporal dev server instead (no Docker). It lives in `<name>.local.test.ts`, which neither `pnpm test`
nor `pnpm test:integration` collects. Run `TEMPORAL_CLI_PATH=/path/to/temporal pnpm test:local-temporal`;
the script sets `VITEST_SUITE=local` and `TEMPORAL_LOCAL_SERVER=1`. Only `TEMPORAL_LOCAL_SERVER` decides
whether such a test skips. Without `TEMPORAL_CLI_PATH` the test fixture downloads the CLI. Example:
`turn-wait-cancel.local.test.ts`, with `TEMPORAL_LOCAL_RACE_RUNS` to set the number of races.

### The test database

The test runners (`scripts/run-tests.mjs` and `scripts/test-integration.mjs`) never run against the
database named in `DATABASE_URL`.

- They derive a dedicated `<db>_test` database from it. A name that already ends in `_test` is used as
  is. For `magnet` that is `magnet_test`.
- When it is missing, the runners create it from `template1` and migrate it. `CREATEDB` is needed only
  for that creation, and the `magnet` role has it.
- `docker compose up` runs the one-shot `db-bootstrap` service, which re-runs
  `infra/postgres/init/01-databases.sh`. That creates `magnet_test` on existing volumes as well as fresh
  ones.
- If creation fails because the role lacks `CREATEDB`, create the database by hand:
  `docker compose exec postgres psql -U postgres -c 'CREATE DATABASE magnet_test OWNER magnet'`.

### Unit and integration suites

- A Vitest suite that needs Postgres, MinIO or the Temporal test server lives in `<name>.db.test.ts`.
  Use `<name>.temporal.test.ts` when it needs only Temporal.
- Every other `*.test.ts` is a unit suite and must not touch services.
- `pnpm test` is the unit run: parallel, service variables stripped, `VITEST_SUITE=unit`. So
  `*.db.test.ts` and `*.temporal.test.ts` never run.
- `pnpm test:integration` runs only those suites (`VITEST_SUITE=integration`) plus the Rust integration
  targets of policy-guard and computer-runtime. Each suite runs exactly once.
- `pnpm test -- path/x.db.test.ts` runs that package in integration mode. `DATABASE_URL` is set to the
  derived `<db>_test` database (created and migrated first, as above) and your other environment
  variables are unchanged.

### policy-guard Rust DB tests

- They log in as the `magnet_policy_guard` login with `POLICY_GUARD_DB_PASSWORD`.
- They run `SET ROLE` to `GUARD_TEST_DB_ROLE` (default `magnet_policy_guard`) on every connection. They
  fail unless that role is neither superuser nor `BYPASSRLS`.
- Seeding uses `DATABASE_URL` as `magnet`.

See [policy-guard](../services/policy-guard/README.md#tests).

### MinIO tests

The scoped-user test (`packages/db/src/minio-scoped-users.db.test.ts`) also needs:

- the four `MINIO_*_PASSWORD` variables and the MinIO root credentials;
- `MINIO_MC_IMAGE`, an image holding `mc`. Use the pinned `docker.io/pgsty/silo` image from
  `docker-compose.yml`, which bundles `mcli` and an `mc` symlink. The test re-runs
  `infra/minio/bootstrap-buckets.sh` in it.

The end-to-end tests run as `magnet-platform-api` (`SHARED_FILES_S3_ACCESS_KEY` / `_SECRET_KEY`). The
checkpoint test, and the worker the core-flow harness starts (with `MINIO_AGENT_WORKER_PASSWORD`), run as
`magnet-agent-worker`.

## CI workflows

The files are in `.github/workflows/`. "Filtered" means the workflow always starts, but a `changes` job skips
the rest when no relevant path changed. This table says what exists, not which checks GitHub requires for a
merge: that is a branch protection setting, not in the repository.

| Workflow             | Starts on                                                   | Filtered            | What it runs                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`             | pull requests, `main`, nightly                              | by affected package | Conflict markers; TypeScript (lint, typecheck, unit and script tests, deploy manifest drift); Rust (rustfmt, clippy, tests); the two [integration jobs](#integration) |
| `web-e2e.yml`        | pull requests, `main`, nightly, manual                      | yes                 | The web app's Playwright tests, with the visual tests in a job of their own                                                                                           |
| `full-stack-e2e.yml` | pull requests, `main`, nightly, manual                      | yes                 | The whole Compose stack, see [Full-stack e2e](#full-stack-e2e)                                                                                                        |
| `dev-all-smoke.yml`  | pull requests, `main`, nightly, manual                      | yes                 | `pnpm dev:all`, then the health path of every service                                                                                                                 |
| `infra.yml`          | pull requests, `main`, nightly, manual                      | yes                 | OpenTofu, Helm, the agent VM image and a kind install, see [Infrastructure](infrastructure.md#ci-jobs)                                                                |
| `image-smoke.yml`    | pull requests that touch the web-app image's inputs, manual | no                  | Builds the web-app image and checks its start-up values                                                                                                               |
| `publish-images.yml` | `main`, `v*` tags, manual                                   | no                  | Builds the public images and pushes them to ghcr                                                                                                                      |
| `agent-vm-image.yml` | `main` when the image's inputs change, manual               | no                  | Builds and pushes the Firecracker agent VM image per environment                                                                                                      |
| `deploy.yml`         | nothing: disabled in the Actions settings                   | no                  | Would build and push the images, then apply staging and production                                                                                                    |

### Script tests

The `TypeScript` job installs pinned, checksummed releases of `age` and Caddy, then runs `scripts/*.test.mjs`.
There, any skipped test or suite fails the job. Without these tools a local run skips the suites that need them.
To skip a script test, use `skip`, never `todo` or an `if` around the test: CI does not notice those.

### Integration

Two path-filtered jobs in `ci.yml` run `pnpm test:integration`, each with its own Postgres:

| Job                  | `INTEGRATION_PART` | What it runs                                                           |
| -------------------- | ------------------ | ---------------------------------------------------------------------- |
| `Integration`        | `vitest`           | The Vitest suites that need Postgres, Temporal or the object store     |
| `Integration (Rust)` | `rust`             | policy-guard and computer-runtime Rust targets that need no feature    |

The `Integration` job does this:

1. Starts the same pinned `pgvector/pgvector` Postgres 18 image as `docker-compose.yml`.
2. Creates roles and databases with `infra/postgres/init/01-databases.sh` and migrates from empty.
3. Starts the object store with the `magnet-shared` bucket and its service users.
4. Runs every Vitest DB test (including the RLS and migration-ledger tests) and the Temporal workflow tests
   against the cached time-skipping test server.

Both jobs fail if a service they need is missing. The `Integration` job also fails on any skipped Vitest
test. The Rust job does not run targets that need a cargo feature (`driver_firecracker`) and does not fail
on an ignored test; `pnpm gate` does fail on an ignored test.

Recommended: require `TypeScript`, `Rust`, `Integration` and `Integration (Rust)` in branch protection. On
25 Dec 2026 GitHub required no status check on `main`.

### Full-stack e2e

The full-stack e2e job (`.github/workflows/full-stack-e2e.yml`) brings up the whole compose stack and
runs `infra/agent-guard-e2e.test.ts`. It runs on PRs and pushes that touch `agent-worker`,
`agent-runtime`, `policy-guard`, `crates`, `proto`, SPIRE config, the tls-init image and its scripts
(`scripts/dev-tls-init.mjs`, `scripts/dev-all-tls*.mjs`), `docker-compose.yml`, `deploy`, `packages`,
`.env.example`, the test itself, `scripts/dev-all-smoke-env.mjs` or the workflow file, nightly, and via
`workflow_dispatch`.

To run it locally, use an isolated compose project so the dev stack is not touched:

```sh
export COMPOSE_PROJECT_NAME=magnet-e2e MAGNET_TLS_DIR="$(mktemp -d)" VM_DRIVER=fake COMPUTER_VMS_AVAILABLE=false
docker compose up -d --build
# once agent-runtime and agent-worker are healthy:
VITEST_SUITE=integration REQUIRE_INTEGRATION_SERVICES=1 TEMPORAL_TEST_SERVER=1 \
  DATABASE_URL=... SHARED_FILES_S3_ENDPOINT=http://localhost:9000 \
  SHARED_FILES_S3_ACCESS_KEY=... SHARED_FILES_S3_SECRET_KEY=... \
  pnpm --filter ./infra exec vitest run --no-passWithNoTests agent-guard-e2e.test.ts
docker compose down -v
```

`DATABASE_URL` and the MinIO credentials (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`) come from your
`.env`.
