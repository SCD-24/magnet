import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MARKER_START,
  parseArgs,
  parseBlock,
  renderBlock,
  spliceBlock,
  touchesDeploy,
  type GateResult,
} from '../scripts/gate.mjs';
import { verifyBody } from '../scripts/gate-verify.mjs';
import {
  BASE,
  COMMAND_STEPS,
  FULL,
  GOOD_ENV,
  OTHER,
  SHA,
  STEP_NAMES,
  cargoLine,
  harness,
  run,
  statuses,
  stepCalls,
} from './gate-harness.js';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const pkg = JSON.parse(read('../package.json')) as { scripts: Record<string, string> };

describe('preflight', () => {
  it('lists every missing variable and tool in one message and runs no step', async () => {
    const h = harness({ noTools: ['cargo', 'buf'] });
    const out = await run(h, [], {});
    expect(out.exitCode).not.toBe(0);
    const message = out.errors.join('\n');
    for (const name of [
      'DATABASE_URL',
      'SHARED_FILES_S3_ENDPOINT',
      'SHARED_FILES_S3_ACCESS_KEY',
      'SHARED_FILES_S3_SECRET_KEY',
      'MINIO_ROOT_USER',
      'MINIO_ROOT_PASSWORD',
      'MINIO_PLATFORM_API_PASSWORD',
      'MINIO_AGENT_WORKER_PASSWORD',
      'MINIO_COMPUTER_RUNTIME_PASSWORD',
      'MINIO_MEMORY_ENGINE_PASSWORD',
      'MINIO_MC_IMAGE',
      'TEMPORAL_TEST_SERVER',
      'cargo',
    ]) {
      expect(message).toContain(name);
    }
    // buf comes from the @bufbuild/buf devDependency, so a missing global buf is not reported.
    expect(message).not.toContain('buf');
    expect(message).toContain('README "Integration tests"');
    expect(stepCalls(h)).toEqual([]);
    expect(statuses(out.result)).toEqual(
      STEP_NAMES.map((n, i) => `${n}:${i === 0 ? 'failed' : 'not_run'}`),
    );
  });

  it('requires TEMPORAL_TEST_SERVER explicitly', async () => {
    const h = harness();
    const env: Record<string, string> = { ...GOOD_ENV };
    delete env.TEMPORAL_TEST_SERVER;
    const out = await run(h, [], env);
    expect(out.exitCode).not.toBe(0);
    expect(out.errors.join('\n')).toContain('TEMPORAL_TEST_SERVER');
    expect(stepCalls(h)).toEqual([]);
  });
});

describe('step order and fail-fast', () => {
  it('runs every step in the fixed order and passes', async () => {
    const h = harness({ changed: ['deploy/services.yaml'] });
    const out = await run(h);
    expect(out.exitCode).toBe(0);
    expect(statuses(out.result)).toEqual(STEP_NAMES.map((n) => `${n}:passed`));
    expect(stepCalls(h)).toEqual(COMMAND_STEPS.map(([, cmd]) => cmd));
    expect(out.logs.join('\n')).toContain(SHA);
  });

  it('migrates the base database after typecheck and before the unit tests', async () => {
    const h = harness();
    const out = await run(h);
    expect(out.exitCode).toBe(0);
    const calls = stepCalls(h);
    const migrate = calls.indexOf('pnpm db:migrate');
    expect(migrate).toBeGreaterThan(calls.indexOf('pnpm typecheck'));
    expect(migrate).toBeLessThan(calls.indexOf('pnpm test'));
  });

  it('runs the unit test step without services and the integration step with them required', async () => {
    const h = harness();
    await run(h);
    const unit = h.envs['pnpm test'] ?? {};
    for (const name of [...Object.keys(GOOD_ENV), 'REQUIRE_INTEGRATION_SERVICES']) {
      expect(unit).not.toHaveProperty(name);
    }
    expect(unit.VITEST_SUITE).toBe('unit');
    const integration = h.envs['pnpm test:integration'] ?? {};
    expect(integration.REQUIRE_INTEGRATION_SERVICES).toBe('1');
    expect(integration.DATABASE_URL).toBe(GOOD_ENV.DATABASE_URL);
  });

  it.each(COMMAND_STEPS.map(([name, cmd]) => ({ name, cmd })))(
    'stops at $name, marks the rest not_run and still writes the result',
    async ({ name, cmd }) => {
      const h = harness({ changed: ['docker-compose.yml'], failOn: cmd, failCode: 7 });
      const out = await run(h);
      expect(out.exitCode).not.toBe(0);
      expect(out.errors.join('\n')).toContain(`gate: FAILED at ${name} (exit 7)`);
      expect(out.errors.join('\n')).toContain(cmd);
      const at = STEP_NAMES.indexOf(name);
      expect(statuses(out.result)).toEqual(
        STEP_NAMES.map((n, i) => `${n}:${i < at ? 'passed' : i === at ? 'failed' : 'not_run'}`),
      );
      const latest = JSON.parse(
        readFileSync(join(h.root, 'test-results/gate/latest.json'), 'utf8'),
      );
      expect(latest.steps.find((s: { name: string }) => s.name === name).exitCode).toBe(7);
      expect(stepCalls(h).at(-1)).toBe(cmd);
    },
  );

  it('fails at zero-skipped when a test was skipped', async () => {
    const h = harness({ unit: ['passed', 'skipped'] });
    const out = await run(h);
    expect(out.exitCode).not.toBe(0);
    expect(out.errors.join('\n')).toContain('gate: FAILED at zero-skipped');
    expect(statuses(out.result).at(-1)).toBe('deploy:check:not_run');
  });
});

describe('affected scoping', () => {
  const partial = {
    full: false,
    pnpm: ['@magnet/a', '@magnet/b'],
    cargo: [],
    integration: false,
    deploy: false,
    reason: '2 files changed since ccccccc',
  };

  it('tests only what a branch affects and skips integration it cannot reach', async () => {
    const h = harness({ affected: partial, unit: [] });
    const out = await run(h);
    expect(out.exitCode).toBe(0);
    expect(h.affectedArgs).toEqual([['--base', BASE]]);
    expect(stepCalls(h)).toContain('pnpm test --affected');
    expect(stepCalls(h)).not.toContain('pnpm test');
    expect(stepCalls(h)).not.toContain('pnpm test:integration');
    const integration = out.result?.steps.find((s) => s.name === 'test:integration');
    expect(integration).toMatchObject({ status: 'skipped' });
    expect(integration?.reason).toContain('merge-base');
    expect(out.result?.affected).toEqual(partial);
    expect(verifyBody(out.block ?? '', SHA).ok).toBe(true);
  });

  it('still runs the integration suites when the branch reaches them', async () => {
    const h = harness({ affected: { ...partial, integration: true }, integration: [] });
    const out = await run(h);
    expect(stepCalls(h)).toContain('pnpm test:integration');
    expect(out.errors.join('\n')).toContain('integration: no tests were reported');
  });

  it('runs everything on main, whatever the branch diff says', async () => {
    const h = harness({ affected: partial, branch: 'main' });
    const out = await run(h);
    expect(h.affectedArgs).toEqual([['--full']]);
    expect(stepCalls(h)).toContain('pnpm test');
    expect(stepCalls(h)).toContain('pnpm test:integration');
    expect(out.result?.affected).toEqual({ ...FULL, reason: 'on main: full run' });
  });

  it('records the affected set and its reason in the block, and reads it back', async () => {
    const out = await run(harness({ affected: partial }));
    const line =
      '- affected: pnpm @magnet/a, @magnet/b; cargo none; integration no (2 files changed since ccccccc)';
    expect(out.block).toContain(line);
    expect(parseBlock(out.block ?? '')?.affected).toBe(line.slice('- affected: '.length));
    const full = await run(harness());
    expect(full.block).toContain('- affected: full (full run requested)');
  });

  it('still verifies a block written before the affected line existed', async () => {
    const out = await run(harness());
    const old = (out.block ?? '').replace(/^- affected: .*\n/m, '');
    expect(old).not.toContain('affected');
    expect(verifyBody(old, SHA).ok).toBe(true);
  });
});

describe('deploy:check', () => {
  it.each([['deploy/helm/magnet/values.yaml'], ['docker-compose.yml'], ['scripts/gen-deploy.mjs']])(
    'runs for a change to %s',
    async (file) => {
      const h = harness({ changed: ['README.md', file] });
      const out = await run(h);
      expect(h.calls).toContain('pnpm deploy:check');
      expect(out.result?.steps.at(-1)?.status).toBe('passed');
    },
  );

  it('is skipped with a reason otherwise', async () => {
    const h = harness({ changed: ['README.md', 'services/x/src/a.ts'] });
    const out = await run(h);
    expect(h.calls).not.toContain('pnpm deploy:check');
    const step = out.result?.steps.at(-1);
    expect(step?.status).toBe('skipped');
    expect(step?.reason).toContain('merge-base');
    expect(out.exitCode).toBe(0);
  });

  it('matches only the deploy paths', () => {
    expect(touchesDeploy(['deploy-notes.md', 'docs/deploy/a.md'])).toBe(false);
    expect(touchesDeploy(['deploy/ci/render-chart.sh'])).toBe(true);
  });
});

describe('test counts', () => {
  it('counts vitest skipped and todo as skipped, and sums cargo output', async () => {
    const h = harness({
      unit: ['passed', 'passed', 'skipped', 'todo', 'failed'],
      integration: ['passed'],
      unitCargo: `${cargoLine(5, 1)}${cargoLine(1)}`,
      integrationCargo: cargoLine(2, 0, 1),
    });
    const out = await run(h);
    expect(out.result?.tests).toEqual({
      unit: { passed: 2, skipped: 2, failed: 1 },
      integration: { passed: 1, skipped: 0, failed: 0 },
      cargo: { passed: 8, ignored: 1, failed: 1 },
    });
    expect(out.exitCode).not.toBe(0);
  });

  it('fails the gate on a cargo ignored test', async () => {
    const h = harness({ unitCargo: cargoLine(4, 2) });
    const out = await run(h);
    expect(out.exitCode).not.toBe(0);
    expect(out.errors.join('\n')).toContain('cargo: 2 ignored');
  });

  it('fails when a suite reports no tests', async () => {
    const out = await run(harness({ integration: [] }));
    expect(out.errors.join('\n')).toContain('integration: no tests were reported');
  });
});

describe('result file', () => {
  it('matches schema 1 and is written under both names', async () => {
    const h = harness();
    const out = await run(h);
    const dir = join(h.root, 'test-results/gate');
    const byName = JSON.parse(readFileSync(join(dir, `${SHA}.json`), 'utf8'));
    expect(byName).toEqual(JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8')));
    expect(byName).toEqual(JSON.parse(JSON.stringify(out.result)));
    expect(Object.keys(byName).sort()).toEqual(
      [
        'affected',
        'baseSha',
        'branch',
        'dirty',
        'finishedAt',
        'schema',
        'sha',
        'startedAt',
        'steps',
        'tests',
        'versions',
      ].sort(),
    );
    expect(byName).toMatchObject({
      schema: 1,
      sha: SHA,
      baseSha: BASE,
      branch: 'feature',
      dirty: false,
      startedAt: '2026-01-02T03:04:05.000Z',
      finishedAt: '2026-01-02T03:04:05.000Z',
      versions: { node: 'v22.0.0', pnpm: 'pnpm 1.0.0', cargo: 'cargo 1.0.0' },
    });
    for (const step of byName.steps) {
      expect(['passed', 'failed', 'skipped', 'not_run']).toContain(step.status);
      expect(step).toHaveProperty('exitCode');
      expect(typeof step.durationMs).toBe('number');
    }
  });
});

describe('--pr', () => {
  it('parses its arguments', () => {
    expect(parseArgs(['--pr', '12', '--allow-dirty'])).toEqual({ pr: '12', allowDirty: true });
    expect(parseArgs(['--pr=7'])).toEqual({ pr: '7', allowDirty: false });
    expect(parseArgs(['--pr']).error).toBeTruthy();
    expect(parseArgs(['--nope']).error).toBeTruthy();
  });

  it('refuses before any step when the PR head differs from HEAD, and never edits', async () => {
    const h = harness({ heads: [OTHER] });
    const out = await run(h, ['--pr', '9']);
    expect(out.exitCode).not.toBe(0);
    expect(out.errors.join('\n')).toContain('push');
    expect(stepCalls(h)).toEqual([]);
    expect(h.calls.some((c) => c.startsWith('gh pr edit'))).toBe(false);
  });

  it('does not edit when the PR head moved during the run', async () => {
    const h = harness({ heads: [SHA, OTHER] });
    const out = await run(h, ['--pr', '9']);
    expect(out.exitCode).not.toBe(0);
    expect(h.edits).toEqual([]);
  });

  it('refuses a dirty tree, and never posts a dirty result', async () => {
    const dirty = harness({ statusOut: ' M a.ts\n' });
    const refused = await run(dirty);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.errors.join('\n')).toContain('dirty');
    expect(stepCalls(dirty)).toEqual([]);

    const allowed = harness({ statusOut: '?? new.ts\n' });
    const out = await run(allowed, ['--allow-dirty']);
    expect(out.exitCode).toBe(0);
    expect(out.result?.dirty).toBe(true);
    expect(verifyBody(out.block ?? '', SHA)).toEqual({
      ok: false,
      message: 'FAILED at dirty-worktree',
    });

    const posted = harness({ statusOut: ' M a.ts\n' });
    await run(posted, ['--allow-dirty', '--pr', '3']);
    expect(posted.calls.some((c) => c.startsWith('gh '))).toBe(false);
  });

  it('splices the block into the PR body via --body-file and is idempotent', async () => {
    const first = harness({ body: 'Intro text\n' });
    const out = await run(first, ['--pr', '9']);
    expect(out.exitCode).toBe(0);
    expect(first.edits).toHaveLength(1);
    expect(first.edits[0]).toBe(spliceBlock('Intro text\n', renderBlock(out.result as GateResult)));
    expect(first.edits[0]).toMatch(/^Intro text\n/);

    const second = harness({ body: first.edits[0] });
    const again = await run(second, ['--pr', '9']);
    expect(again.exitCode).toBe(0);
    expect(second.edits).toEqual([]);
  });

  it('prints the block to paste without --pr', async () => {
    const h = harness();
    const out = await run(h);
    expect(out.logs.join('\n')).toContain(MARKER_START);
    expect(h.calls.some((c) => c.startsWith('gh '))).toBe(false);
  });
});

describe('package.json scripts', () => {
  it('defines gate and gate:verify', () => {
    expect(pkg.scripts['gate']).toBe('node scripts/gate.mjs');
    expect(pkg.scripts['gate:verify']).toBe('node scripts/gate-verify.mjs');
  });
});

describe('process docs', () => {
  it('ships an empty gate block in the PR template', () => {
    const template = read('../.github/pull_request_template.md');
    expect(template).toContain(`${MARKER_START}\n<!-- magnet-gate:end -->`);
    expect(template).toContain('pnpm gate --pr <n>');
  });

  it('asks for a "Not verified" section and an Agent line in the PR template', () => {
    const template = read('../.github/pull_request_template.md');
    expect(template).toContain('\n## Not verified\n');
    expect(template).toContain('Agent: ');
    // The section sits after the gate block so the gate rewrite never touches it.
    expect(template.indexOf('## Not verified')).toBeGreaterThan(
      template.indexOf('magnet-gate:end'),
    );
  });

  it('tells authors to use Closes for full fixes and Refs only for partial work', () => {
    const template = read('../.github/pull_request_template.md');
    expect(template).toContain('`Closes #NNN` when this PR fully fixes');
    expect(template).toContain('`Refs #NNN` only for partial work');
    const workflow = read('../docs/conventions/agent-workflow.md');
    expect(workflow).toContain('`Closes #N`');
    expect(workflow).toContain('`Refs #N` only for partial work');
    expect(workflow).toContain('list what remains');
  });

  it('documents the merge rules and links them from the README', () => {
    expect(read('../docs/conventions/merge-gate.md')).toContain('pnpm gate:verify <n>');
    expect(read('../docs/conventions/agent-workflow.md')).toContain('pnpm gate:verify <n>');
    expect(read('../README.md')).toContain('docs/conventions/merge-gate.md');
  });
});
