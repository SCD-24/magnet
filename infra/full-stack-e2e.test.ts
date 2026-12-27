import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: { filters?: string; [key: string]: unknown };
}

interface Job {
  needs?: string;
  if?: string;
  env?: Record<string, string>;
  'timeout-minutes'?: number;
  steps: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('full-stack-e2e workflow', () => {
  const workflow = parse(read('../.github/workflows/full-stack-e2e.yml')) as Workflow;
  const e2e = workflow.jobs.e2e;
  const runs = e2e.steps.map((step) => step.run ?? '');
  const filters = workflow.jobs.changes.steps.find((step) => step.id === 'filter')?.with?.filters;

  it('triggers on pull_request, push, schedule and workflow_dispatch', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(
      ['pull_request', 'push', 'schedule', 'workflow_dispatch'].sort(),
    );
  });

  it('checks out the changes job blobless with only its own workflow file', () => {
    const checkout = workflow.jobs.changes.steps.find((s) =>
      s.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout?.with).toEqual({
      filter: 'blob:none',
      'sparse-checkout': '.github/workflows/full-stack-e2e.yml',
      'sparse-checkout-cone-mode': false,
    });
  });

  it('gates the e2e job on the changes filter and bounds its runtime', () => {
    expect(e2e.needs).toBe('changes');
    expect(e2e.if).toContain('needs.changes.outputs.e2e');
    expect(e2e['timeout-minutes']).toBeGreaterThan(0);
    expect(filters).toContain('services/agent-worker/**');
    expect(filters).toContain("'infra/tls-init/**'");
    expect(filters).toContain("'scripts/dev-tls-init.mjs'");
    expect(filters).toContain("'scripts/dev-all-tls*.mjs'");
    expect(filters).toContain('.github/workflows/full-stack-e2e.yml');
  });

  it('runs a fake-VM stack in its own compose project and TLS dir', () => {
    expect(e2e.env).toMatchObject({ VM_DRIVER: 'fake', COMPUTER_VMS_AVAILABLE: 'false' });
    expect(e2e.env?.COMPOSE_PROJECT_NAME).toBeTruthy();
    expect(e2e.env?.MAGNET_TLS_DIR).toBeUndefined();
    expect(e2e.steps[0]?.run).toContain('MAGNET_TLS_DIR=$RUNNER_TEMP');
    expect(e2e.steps[0]?.run).toContain('GITHUB_ENV');
  });

  it('runs only agent-guard-e2e.test.ts as a required integration test', () => {
    const step = e2e.steps.find((s) => s.run?.includes('agent-guard-e2e.test.ts'));
    expect(step?.env).toMatchObject({
      VITEST_SUITE: 'integration',
      REQUIRE_INTEGRATION_SERVICES: '1',
    });
    expect(step?.run).toContain('--no-passWithNoTests');
    expect(step?.run).not.toContain('spire-delegated');
  });

  it('starts the stack before the test and never echoes the generated .env', () => {
    const up = runs.findIndex((run) => run.includes('docker compose up -d'));
    const test = runs.findIndex((run) => run.includes('agent-guard-e2e.test.ts'));
    expect(up).toBeGreaterThan(-1);
    expect(up).toBeLessThan(test);
    expect(runs.every((run) => !/cat \.env\b/.test(run))).toBe(true);
  });

  it('always tears the compose stack down in the last step', () => {
    const last = e2e.steps[e2e.steps.length - 1];
    expect(last.if).toBe('always()');
    expect(last.run).toContain('docker compose down');
  });
});
