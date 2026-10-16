import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Step {
  run?: string;
}
interface Job {
  name?: string;
  'timeout-minutes'?: number;
  env?: Record<string, unknown>;
  services?: Record<string, { image?: string }>;
  steps?: Step[];
}
interface Workflow {
  on: { pull_request?: Record<string, unknown> | null };
  jobs: Record<string, Job>;
}

const ci = parse(read('../.github/workflows/ci.yml')) as Workflow;
const compose = parse(read('../docker-compose.yml')) as {
  services: Record<string, { image?: string }>;
};
const pkg = JSON.parse(read('../package.json')) as { scripts: Record<string, string> };
const MAX_TIMEOUT_MINUTES = 10;

describe('ci.yml Integration job', () => {
  const job = ci.jobs['integration'];

  it('has the changes and integration jobs', () => {
    expect(ci.jobs['changes']).toBeDefined();
    expect(job).toBeDefined();
  });

  it('is named Integration with a bounded timeout', () => {
    expect(job?.name).toBe('Integration');
    expect(job?.['timeout-minutes']).toBeLessThanOrEqual(MAX_TIMEOUT_MINUTES);
  });

  it('uses the same postgres image as docker-compose', () => {
    expect(job?.services?.['postgres']?.image).toBe(compose.services['postgres']?.image);
  });

  it('sets the service env and runs pnpm test:integration', () => {
    expect(job?.env).toHaveProperty('DATABASE_URL');
    expect(job?.env).toHaveProperty('TEMPORAL_TEST_SERVER');
    expect(job?.steps?.some((s) => s.run === 'pnpm test:integration')).toBe(true);
  });

  it('is path-filtered by the changes job, not workflow-level paths', () => {
    expect(ci.on.pull_request ?? {}).not.toHaveProperty('paths');
  });

  it('has the root script and README docs', () => {
    expect(pkg.scripts['test:integration']).toBeTruthy();
    expect(read('../README.md')).toContain('pnpm test:integration');
  });
});
