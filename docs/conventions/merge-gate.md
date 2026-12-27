# Merge gate

GitHub Actions also runs CI, but merging is still guarded by one local command that ties its result to the commit it ran on. The only exception is [When the gate cannot run](#when-the-gate-cannot-run).

## Running it

1. Set up the integration environment (README, [Integration tests](../../README.md#integration-tests)): `pnpm infra:up`, a MinIO with the `magnet-shared` bucket, the `.env` values exported, `DATABASE_URL`, and `TEMPORAL_TEST_SERVER` set explicitly (the gate does not use the runner's silent default). `cargo` must be on `PATH`; `buf` comes from the `@bufbuild/buf` devDependency installed by `pnpm install`.
2. Commit everything and push. The gate refuses a dirty worktree (tracked changes or untracked files outside `.gitignore`), because the result must describe the commit. `--allow-dirty` runs anyway, but marks the result `dirty: true` and it can never verify.
3. Run `pnpm gate --pr <n>` after your last push. Without `--pr` it prints the block to paste into the PR body.

The steps run in this order and stop at the first failure (`gate: FAILED at <step> (exit N)`, with the command to rerun; the remaining steps are recorded as `not_run`):

1. `preflight`: every missing variable or tool is named in one message.
2. `install`: `pnpm install --frozen-lockfile`.
3. `lint:prettier`, `lint:no-comments` (`node scripts/strip-comments.mjs --check`: no code comment outside the allowlist in `scripts/no-comments`), `lint:eslint` (one cached root ESLint run over packages, services and infra), `lint:web-app`, `lint:buf`, `lint:rustfmt`, `lint:clippy`.
4. `typecheck`: `pnpm typecheck`.
5. `db:migrate`: `pnpm db:migrate` against `DATABASE_URL`, so a fresh database works for the integration step. Already-applied migrations are skipped, so rerunning it is safe.
6. `test`: `pnpm test`, the unit run: parallel, with the service variables (`DATABASE_URL`, `TEMPORAL_TEST_SERVER`, `SHARED_FILES_S3_*`, `MINIO_*`, `REQUIRE_INTEGRATION_SERVICES`) removed from its environment and `VITEST_SUITE=unit`, so no `*.db.test.ts` / `*.temporal.test.ts` suite runs (Vitest JSON reports go to `test-results/gate/reports/unit`). Unless the scope is full, it runs `pnpm test --affected` instead (see [Scope](#scope)).
7. `test:integration`: `pnpm test:integration`, which runs only those service-backed Vitest suites (`VITEST_SUITE=integration`) plus the Rust integration targets of policy-guard and computer-runtime (one `cargo test --no-fail-fast -p <package> --test <target>...` per package, with the targets read from `cargo metadata`; a target that needs a cargo feature runs only when `INTEGRATION_CARGO_FEATURES` names it); reports in `test-results/gate/reports/integration`. Every Vitest suite therefore runs exactly once. The step is skipped, with a reason, unless the `integration` flag is set.
8. `zero-skipped`: no Vitest `skipped`/`todo`/`failed` test and no cargo `ignored` or failed test, and every suite reported tests.
9. `deploy:check`: `pnpm deploy:check`, only when the diff from `git merge-base origin/main HEAD` touches `deploy/`, `docker-compose.yml` or `scripts/gen-deploy.mjs`; otherwise `skipped` with that reason.

Web E2E (Playwright) is not part of the gate yet.

## Migrations: run the chain as `magnet` from empty

The gate's `db:migrate` step runs against whatever `DATABASE_URL` points at, usually a database that is already migrated, and a developer's database may have been set up by a superuser. Neither shows what the deploy sees: the migrator is the plain `magnet` role (CREATEROLE, CREATEDB, no SUPERUSER). Migration 0285 used a function-level `SET runtime.work_item_sweep = 'on'`, which only a superuser may do; it passed every test run as superuser and broke the deploy (fixed in #1235). When a PR adds or changes a file in `db/migrations/`, run `scripts/check-migrate-as-magnet.sh` before merging. It starts a throwaway Postgres cluster, runs `infra/postgres/init/01-databases.sh`, then runs `pnpm db:migrate` as `magnet` twice and requires `applied N migration(s)` and then `applied 0 migration(s)`, the same check as CI's `Migrate from empty` step. It needs the Postgres server binaries (`PG_BIN`, with pgvector) and nothing else; it never touches your dev stack. State in the PR body that it passed. Give each migration its own number. Take the next free number when you open the PR and again after every rebase, because the file name is the key under which a database records it as applied and cannot change once one has applied it; `packages/db/src/migration-prefixes.test.ts` fails on a new number that two files share.

## Scope

`scripts/affected.mjs` diffs `HEAD` against `git merge-base origin/main HEAD`, maps each changed path to the pnpm workspace package and cargo crate that owns it, adds everything that depends on them, and prints one JSON line: `{full, pnpm, cargo, integration, deploy, reason}`. A `proto/` change seeds `@magnet/guard-proto` and the `guard-proto` crate; changes under `deploy/`, `.github/workflows/`, `docker-compose.yml` or `.env.example` seed `@magnet/infra` so its Compose, Helm, deploy-drift and workflow-hardening suites run on PRs. A change to `THIRD_PARTY.md` seeds `@magnet/infra` and `@magnet/web-app`, whose tests and web build read it. Other Markdown, `docs/`, `.forestree/` and other `.github/` files are known not to matter; any other path no package owns forces a full run.

- `integration` is set when a path the integration suites depend on changed (`db/`, `packages/`, `services/`, `crates/`, `proto/`, `scripts/`, the postgres and minio infra, the CI workflow and actions, the root manifests and lockfiles).
- `deploy` is set when `deploy/`, `docker-compose.yml` or `scripts/gen-deploy.mjs` changed.

Where the scope is decided:

- Pull requests: the `Changes` job of `.github/workflows/ci.yml` runs `affected.mjs --base HEAD^1` on the merge commit GitHub checks out, so the base is the branch the PR was merged into and the diff is exactly the PR's changes, and the TypeScript, Rust and Integration jobs run only for the affected packages, crates and integration flag.
- Push to `main` and the nightly schedule (`0 3 * * *`): `affected.mjs --full`, so everything runs.
- The gate follows the same rule: on `main`, or with no merge-base, it runs full; otherwise it uses the affected set. It has no schedule, so the nightly full run exists only in CI.

Fallbacks: any doubt gives a full run, and `reason` says why. That covers a trigger path (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `vitest.shared.ts`, `tsconfig.base.json`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.github/workflows/ci.yml`, `.forestree/checks.json`, anything under `scripts/`, `db/` or `.github/actions/`, or a root eslint or prettier config), an unowned path that is not ignorable, a failed git, `cargo metadata` or manifest read, `--full` or `AFFECTED_FULL=1`, and a base equal to `HEAD` with no changes.

An affected unit run tests only the affected packages (`pnpm --filter <name> run test`) and crates (`cargo test -p <name>`), and nothing when none is affected. Named test files passed to `pnpm test` win over `--affected`.

## Sandbox skips

`pnpm test` and `pnpm test --affected`, and so the gate's `test` step, pass cargo the socket skips from `scripts/sandbox-skips.mjs`. When `CI` is unset, it probe-binds a unix socket in a temp directory and `127.0.0.1` port 0. Only if one bind fails with EPERM, EACCES or EAFNOSUPPORT does cargo get `--skip` for `desktop::dial`, `driver::firecracker`, `driver::relay_tls` and `api::auth::tests::shared_computer`, with a warning on stderr that names them. Other errors, a successful probe, or any non-empty `CI` never skip anything.

The skip is not in the result file, so a sandbox run can still record PASS. The stderr warning is the only record. The filters do not cover every test that binds a socket. Where 127.0.0.1 is refused, several hundred more fail, in Rust and TypeScript. Do not add filters for them: run them as a job.

### Run the tests as a job

On a Magnet agent computer, `exec` refuses binds on 127.0.0.1, but `run_job` allows them. `run_job` refuses unix sockets, and so does `exec` in an unattended run. If tests fail in `exec` with `EPERM` on a bind, run them again with `run_job` before you look for a defect. `EAFNOSUPPORT` means that a unix socket was refused; a job does not help there.

A job has no network, so run `pnpm install` and `cargo fetch` first. Set `minutes` high enough (at most 120) and write the output to a file. Start one job at a time, from the repository root:

```sh
VITEST_SUITE=unit pnpm -r --no-bail --if-present --workspace-concurrency=1 test > ~/ts-tests.log 2>&1; echo "exit $?" >> ~/ts-tests.log
```

```sh
RUST_TEST_THREADS=1 cargo test --workspace --offline --no-fail-fast -- --skip desktop::dial --skip driver::firecracker --skip driver::relay_tls --skip api::auth::tests::shared_computer > ~/rust-tests.log 2>&1; echo "exit $?" >> ~/rust-tests.log
```

These still fail in a job because of the sandbox:

- `services/agent-worker`: the unix socket test in `spire-svids.test.ts`.
- `services/vm-daemon`: tests that need a unix socket, `sync::misplaced::tests` (the setgid bit is refused), and `api_scratch::tests::a_home_not_owned_by_an_agent_uid_is_refused_and_kept` (depends on the user id).

Check any other failure. In the PR, list the failures and the skipped filters, and say that the tests ran as a job. Without `DATABASE_URL`, Rust database tests return early and count as passed, so they prove nothing. A job run does not replace the gate or CI.

## Result file

The result is written even when a step fails, to `test-results/gate/<sha>.json` and `test-results/gate/latest.json` (gitignored). Schema 1: `sha`, `baseSha`, `branch`, `dirty`, `startedAt`, `finishedAt`, `versions` (node, pnpm, cargo), `steps[]` (`name`, `status` of `passed|failed|skipped|not_run`, `exitCode`, `durationMs`, `reason?`) and `tests` (`unit` and `integration` as `passed/skipped/failed`, `cargo` as `passed/ignored/failed`). Counts come from the Vitest JSON reports and from cargo's `test result:` lines. `affected` holds the scope's fields (see [Scope](#scope)); results written before scoping have none.

The affected set is resolved once, before the steps are planned. `affected.mjs` prints it to stdout (CI copies it into job outputs), `pnpm test --affected` prints it to stderr as `affected: {...}`, and the gate logs it as `gate: affected {...}` and stores it as `affected` in the result file.

## The PR block

`pnpm gate --pr <n>` first checks that `gh pr view <n> --json headRefOid` equals `HEAD` (push first otherwise), then replaces only the text between `<!-- magnet-gate:start -->` and `<!-- magnet-gate:end -->` in the PR body with `gh pr edit <n> --body-file`. If the markers are missing it appends the block. Running it twice leaves the body unchanged. The block is generated only from the result file: full head SHA, PASS/FAIL, finish time, each step, test counts, the affected set (one `- affected:` line: `full (<reason>)`, or the packages, crates and integration flag) and whether `deploy:check` ran.

`pnpm gate:verify <n> [--head <sha>]` exits 0 only when the block parses, its SHA equals the PR head (and `--head <sha>` when given, which must be the full 40 characters; a shorter value prints the usage line and exits 2), every step is `passed` or `skipped` with a reason, no test was skipped, ignored or failed, the PR body has an `Agent:` line (#885; the handle of the agent, `human`, or `outside Magnet: <tool>`; HTML comments do not count, so the unfilled template placeholder fails), the PR is not a draft, `reviewDecision` is not `CHANGES_REQUESTED`, no `hold`/`do-not-merge`/`wip` label is set, and no hold is active. Holds are read from PR comments and review bodies. To hold, start any line with `HOLD`, `ON HOLD`, `DO NOT MERGE` (also with hyphens, `DO-NOT-MERGE`) or `DON'T MERGE`, for example `HOLD: <reason>`. The words must start a line, so `Blocker found. DO NOT MERGE.` on one line does not count. Bold text, list markers, task boxes, emoji (also as `:shortcode:`), `@handle`s and single words in plain ASCII letters that end in `:` or `]` (`Verdict:`, `[infosec-mag]`, not `Prüfung:`) before them are fine, but a marker in a quote, inline code or strikethrough does not count, nor does `Hold on` followed by `,`, `.`, `!` or the end of the line. Prefer `HOLD: <reason>`. A line that starts with `Hold cleared` is never a hold, whatever follows, and neither is a marker joined to another word (`HOLD_UNTIL_FIXED`, `DO_NOT_MERGE_YET`). Anyone can hold. To clear, post a comment or review whose first line is only `UNHOLD`, `HOLD CLEARED` or `CLEAR HOLD`, with the reason on the lines below it; a comment that also has a hold line is a hold. Before a clear, only bold text, list markers, emoji characters and `@handle`s are fine, not a shortcode with a letter in it (`:white_check_mark:`), a checked task box or a label. A shortcode without letters, such as `:+1:`, counts as an emoji character. A reason line such as `Reason: hold was for F1` counts as a hold. Only an account GitHub lists as `OWNER`, `MEMBER` or `COLLABORATOR` can clear. The latest one wins, and a tie is held. Otherwise it prints one of `STALE: gate ran on <sha7>, PR head is <sha7>`, `HEAD MOVED: expected <sha7>, PR head is <sha7>`, `DRAFT: PR is still a draft`, `CHANGES REQUESTED: unresolved change request on PR`, `HOLD: label <name>`, `HOLD: active hold comment on PR`, `MISSING`, `FAILED at <step>`, `SKIPPED TESTS: <n>`, `AGENT LINE MISSING`, `AGENT LINE INVALID` or `MALFORMED` and exits non-zero.

## Merge rules

- Reviewers and merging agents run `pnpm gate:verify <n> --head <reviewed-sha>` right before approving or merging, and refuse on any non-zero result, except under [When the gate cannot run](#when-the-gate-cannot-run). Give the full 40-character SHA.
- Between agents, the hold comment and the review file are the blocking signals. All agents share one GitHub account, and GitHub does not let a PR's author request changes on it.
- Re-read the latest room messages and PR comments/reviews in the same turn before merging; never merge while a teammate is actively pushing a fix or holding the PR.
- Clear a hold only if you set it, or if the agent that set it agreed. All agents share one GitHub account, so the script cannot check this. Sign the comment with your handle.
- To hold again, post a new comment. Editing an old one keeps its old time.
- Pass `--match-head-commit <reviewed-sha>` (or GitHub's `sha` parameter) when merging so GitHub atomically rejects the merge if a newer commit landed.
- Any push after the gate makes the result stale; rerun `pnpm gate --pr <n>`.
- Keep docs in sync in the same PR: run `pnpm docs:check` (and `pnpm docs:check --diff` to see which docs match your changed paths). `scripts/check-docs-drift.test.mjs` also runs in CI on every PR.
- After UI changes or deploys, run `pnpm ui:smoke <url> [--out <dir>]` (or inspect the live page directly) at both desktop (`1280x900`) and phone (`390x844`) viewports before marking the rollout done. The smoke opens pages signed out, so a PASS says nothing about UI behind sign-in: check that in a signed-in browser or list it as not checked. A `->` in the output shows where a page redirected. Read the result only from the `[PASS]` or `[FAIL]` at the start of a line: the page chooses the address after `->`.
- The block is a self-attestation, not proof. No workflow runs `gate:verify` yet; one should run it as a required check, and the `Integration` and `Integration (Rust)` jobs stay authoritative.

## When the gate cannot run

Some machines lack the services the gate needs, so it stops at `preflight`. A PR written by an agent of this project or by the owner may then be merged without a passing block, but only if all of these hold for the exact PR head:

1. `gate:verify` answers `MISSING` or `FAILED at preflight`. Any other refusal stands.
2. The PR body names what `preflight` reported missing and lists the checks that did run, with their results.
3. CI has finished on that head: `Changes`, `TypeScript` and `Rust` succeeded, `Integration` and `Integration (Rust)` succeeded or were skipped by the path filter, and no other check failed, was cancelled or is still running.
4. `node scripts/strip-comments.mjs --check` passed on that head. CI runs it as `no-comments` in the `Lint` step of the `TypeScript` job, on every PR (on GitHub's merge of the head into the base branch). If that step's log does not list `no-comments` in its `--only=` command (a run from before CI had the check), run it by hand on that head.
5. infosec-mag approved that head.
6. The merging agent checked by hand what `gate:verify` did not reach: the PR is not a draft, has no change request, no hold label and no active hold, and its body has a valid `Agent:` line. `gate:verify` stops at the missing or failed block, so its answer says nothing about holds.
7. The merge passes the approved SHA as `--match-head-commit` (or `sha`), and a PR comment says that the merge used this exception.

If one of them does not hold, run the gate on a machine that has the services, or ask the owner. The exception never covers outside contributions.
