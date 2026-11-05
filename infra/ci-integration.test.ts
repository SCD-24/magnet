import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  name?: string;
  'timeout-minutes'?: number;
  env?: Record<string, unknown>;
  services?: Record<string, { image?: string }>;
  steps?: Step[];
}
interface Workflow {
  env?: Record<string, unknown>;
  on: { pull_request?: Record<string, unknown> | null };
  jobs: Record<string, Job>;
}

const ci = parse(read('../.github/workflows/ci.yml')) as Workflow;
const infraWorkflow = parse(read('../.github/workflows/infra.yml')) as Workflow;
const compose = parse(read('../docker-compose.yml')) as {
  services: Record<string, { image?: string }>;
};
const pkg = JSON.parse(read('../package.json')) as { scripts: Record<string, string> };
const MAX_TIMEOUT_MINUTES = 18;
const WORKSPACE_PARENTS = ['apps', 'packages', 'services'];
// tsc --noEmit invocations across workspace typecheck scripts at the time of writing; a lower
// count means the directory walk is missing packages.
const MIN_TSC_INVOCATIONS = 19;

describe('changes jobs fetch only the paths they read', () => {
  const checkoutOf = (workflow: Workflow) =>
    workflow.jobs['changes']?.steps?.find((s) => s.uses?.startsWith('actions/checkout@'));

  // ci.yml: `git diff --name-only` reads trees only, so only the workflow file is checked out.
  // infra.yml: dorny/paths-filter with inline filters reads no files (API on pull_request, git
  // objects on push).
  it.each([
    ['ci.yml', ci, '.github/workflows/ci.yml'],
    ['infra.yml', infraWorkflow, '.github/workflows/infra.yml'],
  ])('%s checks out blobless with an exact non-cone sparse list', (_name, workflow, path) => {
    expect(checkoutOf(workflow)?.with).toEqual({
      filter: 'blob:none',
      'sparse-checkout': path,
      'sparse-checkout-cone-mode': false,
    });
  });
});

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

describe('ci.yml Rust disk use', () => {
  it('builds test binaries with line tables only, so runners keep free disk', () => {
    expect(ci.env?.['CARGO_PROFILE_DEV_DEBUG']).toBe('line-tables-only');
    expect(ci.env?.['CARGO_PROFILE_TEST_DEBUG']).toBe('line-tables-only');
  });
});

describe('typecheck cache', () => {
  const action = parse(read('../.github/actions/setup-node-pnpm/action.yml')) as {
    inputs: Record<string, { default?: string }>;
    runs: { steps: (Step & { if?: string })[] };
  };
  const cacheStep = action.runs.steps.find((s) => s.with?.['path']?.toString().includes('tsc'));

  it('is an opt-in setup input caching the per-package tsc directories', () => {
    expect(action.inputs['typecheck-cache']?.default).toBe('false');
    expect(cacheStep?.if).toBe("inputs.typecheck-cache == 'true'");
    expect(cacheStep?.with?.['path']).toContain('services/*/node_modules/.cache/tsc');
    expect(String(cacheStep?.with?.['key'])).toContain('github.sha');
    expect(String(cacheStep?.with?.['restore-keys'])).not.toContain('github.sha');
  });

  it('is enabled by the TypeScript job only', () => {
    const enabled = Object.entries(ci.jobs)
      .filter(([, j]) => j.steps?.some((s) => s.with?.['typecheck-cache'] === 'true'))
      .map(([name]) => name);
    expect(enabled).toEqual(['typescript']);
  });

  it('gives every typecheck script its own incremental tsbuildinfo file', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const packageDirs = [
      'infra',
      ...WORKSPACE_PARENTS.flatMap((parent) =>
        readdirSync(`${repoRoot}${parent}`, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => `${parent}/${d.name}`),
      ),
    ].filter((dir) => existsSync(`${repoRoot}${dir}/package.json`));
    const scripts = packageDirs
      .map(
        (dir) => JSON.parse(read(`../${dir}/package.json`)) as { scripts?: Record<string, string> },
      )
      .flatMap((p) => (p.scripts?.['typecheck'] ? [p.scripts['typecheck']] : []))
      .filter((s) => s.includes('tsc'));
    const files = scripts.flatMap((s) =>
      [...s.matchAll(/--tsBuildInfoFile (\S+)/g)].map((m) => m[1]),
    );
    const invocations = scripts.flatMap((s) => s.match(/\btsc --noEmit/g) ?? []);
    expect(invocations.length).toBeGreaterThanOrEqual(MIN_TSC_INVOCATIONS);
    expect(files).toHaveLength(invocations.length);
    expect(new Set(files).size).toBe(files.length);
    for (const f of files) expect(f).toMatch(/^node_modules\/\.cache\/tsc\/.+\.tsbuildinfo$/);
  });
});
