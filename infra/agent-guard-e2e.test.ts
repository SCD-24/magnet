import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const project = (process.env['COMPOSE_PROJECT_NAME'] ?? basename(root))
  .toLowerCase()
  .replace(/[^a-z0-9_-]/g, '');
const TEST_TIMEOUT_MS = 60_000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_LENGTH = 26;
const ULID_TIME_CHARS = 10;
const SCREENSHOT = { toolRef: 'computer@1:screenshot', destination: 'internal:computer' };
const GUARD_OUTCOME = /^outcome: (ALLOW|ASK|BLOCK|DENY|EXPIRED)$/m;

const containerOf = (service: string): string => {
  const labels = [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`];
  const filters = labels.flatMap((l) => ['--filter', `label=${l}`]);
  const out = spawnSync('docker', ['ps', '-q', ...filters], { encoding: 'utf8' });
  return out.status === 0 ? (out.stdout.trim().split('\n')[0] ?? '') : '';
};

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

const execNode = (container: string, script: string, args: string[]) =>
  spawnSync('docker', ['exec', container, 'node', script, ...args], { encoding: 'utf8' });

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
