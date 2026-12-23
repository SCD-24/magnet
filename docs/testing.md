# Testing

GitHub Actions runs the workflows described below. `deploy.yml` is turned off. Merges still need
the local gate (see [merge gate](conventions/merge-gate.md)).

## Integration tests

Before merging, run the whole local gate with `pnpm gate --pr <n>` and verify it with
`pnpm gate:verify <n>`. See [merge gate](conventions/merge-gate.md).

### Run them locally

The steps are in the README: [Integration tests](../README.md#integration-tests).

They need the Rust toolchain. The first run downloads the Temporal test server. Set
`TEMPORAL_TEST_SERVER_DIR` to reuse a directory. The runner sets `REQUIRE_INTEGRATION_SERVICES=1`, so
nothing skips silently.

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

### Integration

The `Integration` job (path-filtered) does this:

1. Starts the same pinned `pgvector/pgvector` Postgres 18 image as `docker-compose.yml`.
2. Creates roles and databases with `infra/postgres/init/01-databases.sh` and migrates from empty.
3. Runs every DB test (including the RLS and migration-ledger tests), the Temporal workflow tests against
   the cached time-skipping test server, and policy-guard's Rust DB tests.

It fails if a service is missing or any test is skipped. Mark `Integration` as a required check next to
TypeScript and Rust in branch protection.

### Full-stack e2e

The full-stack e2e job (`.github/workflows/full-stack-e2e.yml`) brings up the whole compose stack and
runs `infra/agent-guard-e2e.test.ts`. It runs on PRs and pushes that touch `agent-worker`,
`agent-runtime`, `policy-guard`, `crates`, `proto`, SPIRE config, compose or `packages`, nightly, and via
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
