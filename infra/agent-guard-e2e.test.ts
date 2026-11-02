// MANUAL ONLY for now: not run in CI. It docker-execs into compose-run agent-runtime and
// agent-worker containers, which need the spire-agent admin socket mounted
// (SPIRE_AGENT_ADMIN_SOCKET) and GUARD_URL / GUARD_TLS_CA set. dev-all-smoke does not provide
// them: dev:all runs those services as host processes without them. A separate plan set will
// add a full-stack CI job. To run it by hand, with .env filled in (copy .env.example):
//   docker compose up -d --build
//   VITEST_SUITE=integration REQUIRE_INTEGRATION_SERVICES=1 \
//     DATABASE_URL=... TEMPORAL_TEST_SERVER=1 SHARED_FILES_S3_ENDPOINT=http://localhost:9000 \
//     SHARED_FILES_S3_ACCESS_KEY=... SHARED_FILES_S3_SECRET_KEY=... \
//     pnpm --filter ./infra exec vitest run --no-passWithNoTests agent-guard-e2e.test.ts
// (vitest.shared.ts REQUIRED_SERVICE_VARS lists the five service variables; take DATABASE_URL and
// the MinIO credentials from .env as the dev-all-smoke SPIRE step does.)
// Live-stack proof: an agent tool call reaches a Guard decision over mTLS with the agent's SPIRE
// SVID. agent-runtime's own SPIRE client registers the agent entry (dist/dev/register-entry.js);
// agent-worker's own Guard client, with its SPIRE SVID source, proposes a computer screenshot
// (dist/dev/propose.js). No model is involved. Needs the compose stack up
// (`docker compose up -d --build`); an integration-partition suite: skipped when the stack is
// down, a failure under REQUIRE_INTEGRATION_SERVICES=1. COMPOSE_PROJECT_NAME selects the stack.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const project = (process.env['COMPOSE_PROJECT_NAME'] ?? basename(root))
  .toLowerCase()
  .replace(/[^a-z0-9_-]/g, '');
/** Bounds the propose call: entry sync (5 s) plus the worker's SVID wait (15 s). */
const TEST_TIMEOUT_MS = 60_000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_LENGTH = 26;
/** ULID time part: 48 bits in 10 base-32 characters. */
const ULID_TIME_CHARS = 10;
/** The real computer screenshot tool (db/migrations/0066_computer_tool.sql): no arguments. */
const SCREENSHOT = { toolRef: 'computer@1:screenshot', destination: 'internal:computer' };
/** Guard outcomes formatOutcome prints (guard.v1 Outcome names). */
const GUARD_OUTCOME = /^outcome: (ALLOW|ASK|BLOCK|DENY|EXPIRED)$/m;

/** Running container id of a compose service of this project, or '' when there is none. */
const containerOf = (service: string): string => {
  const labels = [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`];
  const filters = labels.flatMap((l) => ['--filter', `label=${l}`]);
  const out = spawnSync('docker', ['ps', '-q', ...filters], { encoding: 'utf8' });
  return out.status === 0 ? (out.stdout.trim().split('\n')[0] ?? '') : '';
};

/** A fresh ULID (48-bit time, 80 random bits), the agent id format policy-guard expects. */
const ulid = (): string => {
  let time = Date.now();
  let head = '';
  for (let i = 0; i < ULID_TIME_CHARS; i++, time = Math.floor(time / CROCKFORD.length)) {
    head = CROCKFORD[time % CROCKFORD.length] + head;
  }
  const tail = [...randomBytes(ULID_LENGTH - head.length)].map(
    (b) => CROCKFORD[b % CROCKFORD.length],
  );
  return head + tail.join('');
};

/** `node <script> ...args` inside a container (the images ship compiled dist/, not tsx). */
const execNode = (container: string, script: string, args: string[]) =>
  spawnSync('docker', ['exec', container, 'node', script, ...args], { encoding: 'utf8' });

/** Run a dev script in a container; throws with its output unless it exits 0. */
const execOk = (container: string, script: string, args: string[]): string => {
  const out = execNode(container, script, args);
  if (out.status !== 0) {
    throw new Error(`${script} exited ${String(out.status)}: ${out.stderr}${out.stdout}`);
  }
  return out.stdout;
};

const runtime = containerOf('agent-runtime');
const worker = containerOf('agent-worker');
const stackRequired = process.env['REQUIRE_INTEGRATION_SERVICES'] === '1';

describe.skipIf((!runtime || !worker) && !stackRequired)(
  'agent-worker -> Guard with a SPIRE agent SVID (live compose stack)',
  () => {
    const agentId = ulid();
    const since = new Date().toISOString();
    let registered = false;

    beforeAll(() => {
      if (!runtime || !worker) {
        throw new Error(`no running agent-runtime and agent-worker for ${project}`);
      }
      execOk(runtime, 'dist/dev/register-entry.js', ['--agent', agentId]);
      registered = true;
    });

    afterAll(() => {
      if (registered)
        execOk(runtime, 'dist/dev/register-entry.js', ['--agent', agentId, '--remove']);
    });

    it(
      'gets a Guard decision for a computer screenshot, not tool unavailable',
      () => {
        const stdout = execOk(worker, 'dist/dev/propose.js', [
          ...['--task', ulid(), '--agent', agentId, '--definition-version', '1'],
          ...['--tool-ref', SCREENSHOT.toolRef, '--destination', SCREENSHOT.destination],
          ...['--credential', '', '--args', '{}'],
        ]);
        expect(stdout).toMatch(GUARD_OUTCOME);
        expect(stdout).not.toContain('tool unavailable in this environment');
        const logs = spawnSync('docker', ['logs', '--since', since, worker], { encoding: 'utf8' });
        const mine = `${logs.stdout}${logs.stderr}${stdout}`
          .split('\n')
          .filter((line) => line.includes(agentId));
        expect(mine.filter((l) => /guard\.unavailable|MissingAgentSvid/.test(l))).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
