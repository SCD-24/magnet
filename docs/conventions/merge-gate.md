# Merge gate

GitHub Actions is off, so merging is guarded by one local command that ties its result to the commit it ran on.

## Running it

1. Set up the integration environment (README, [Integration tests](../../README.md#integration-tests)): `pnpm infra:up`, a MinIO with the `magnet-shared` bucket, the `.env` values exported, `DATABASE_URL`, and `TEMPORAL_TEST_SERVER` set explicitly (the gate does not use the runner's silent default). `cargo` must be on `PATH`; `buf` comes from the `@bufbuild/buf` devDependency installed by `pnpm install`.
2. Commit everything and push. The gate refuses a dirty worktree (tracked changes or untracked files outside `.gitignore`), because the result must describe the commit. `--allow-dirty` runs anyway, but marks the result `dirty: true` and it can never verify.
3. Run `pnpm gate --pr <n>` after your last push. Without `--pr` it prints the block to paste into the PR body.

The steps run in this order and stop at the first failure (`gate: FAILED at <step> (exit N)`, with the command to rerun; the remaining steps are recorded as `not_run`):

1. `preflight`: every missing variable or tool is named in one message.
2. `install`: `pnpm install --frozen-lockfile`.
3. `lint:prettier`, `lint:eslint` (one cached root ESLint run over packages, services and infra), `lint:web-app`, `lint:buf`, `lint:rustfmt`, `lint:clippy`.
4. `typecheck`: `pnpm typecheck`.
5. `db:migrate`: `pnpm db:migrate` against `DATABASE_URL`, so a fresh database works for the integration step. Already-applied migrations are skipped, so rerunning it is safe.
6. `test`: `pnpm test`, the unit run: parallel, with the service variables (`DATABASE_URL`, `TEMPORAL_TEST_SERVER`, `SHARED_FILES_S3_*`, `MINIO_*`, `REQUIRE_INTEGRATION_SERVICES`) removed from its environment and `VITEST_SUITE=unit`, so no `*.db.test.ts` / `*.temporal.test.ts` suite runs (Vitest JSON reports go to `test-results/gate/reports/unit`).
7. `test:integration`: `pnpm test:integration`, which runs only those service-backed Vitest suites (`VITEST_SUITE=integration`) plus the Rust integration targets of policy-guard and computer-runtime (`cargo test --no-fail-fast -p policy-guard -p computer-runtime --test '*'`); reports in `test-results/gate/reports/integration`. Every Vitest suite therefore runs exactly once.
8. `zero-skipped`: no Vitest `skipped`/`todo`/`failed` test and no cargo `ignored` or failed test, and every suite reported tests.
9. `deploy:check`: `pnpm deploy:check`, only when the diff from `git merge-base origin/main HEAD` touches `deploy/`, `docker-compose.yml` or `scripts/gen-deploy.mjs`; otherwise `skipped` with that reason.

Web E2E (Playwright) is not part of the gate yet.

## Result file

The result is written even when a step fails, to `test-results/gate/<sha>.json` and `test-results/gate/latest.json` (gitignored). Schema 1: `sha`, `baseSha`, `branch`, `dirty`, `startedAt`, `finishedAt`, `versions` (node, pnpm, cargo), `steps[]` (`name`, `status` of `passed|failed|skipped|not_run`, `exitCode`, `durationMs`, `reason?`) and `tests` (`unit` and `integration` as `passed/skipped/failed`, `cargo` as `passed/ignored/failed`). Counts come from the Vitest JSON reports and from cargo's `test result:` lines.

## The PR block

`pnpm gate --pr <n>` first checks that `gh pr view <n> --json headRefOid` equals `HEAD` (push first otherwise), then replaces only the text between `<!-- magnet-gate:start -->` and `<!-- magnet-gate:end -->` in the PR body with `gh pr edit <n> --body-file`. If the markers are missing it appends the block. Running it twice leaves the body unchanged. The block is generated only from the result file: full head SHA, PASS/FAIL, finish time, each step, test counts and whether `deploy:check` ran.

`pnpm gate:verify <n>` exits 0 only when the block parses, its SHA equals the PR head, every step is `passed` or `skipped` with a reason, and no test was skipped, ignored or failed. Otherwise it prints one of `STALE: gate ran on <sha7>, PR head is <sha7>`, `MISSING`, `FAILED at <step>`, `SKIPPED TESTS: <n>` or `MALFORMED` and exits non-zero.

## Merge rules

- Reviewers and merging agents run `pnpm gate:verify <n>` right before approving or merging, and refuse on any non-zero result.
- Any push after the gate makes the result stale; rerun `pnpm gate --pr <n>`.
- The block is a self-attestation, not proof. When Actions returns, a small workflow should run `gate:verify` as a required check, and the `Integration` job stays authoritative.
