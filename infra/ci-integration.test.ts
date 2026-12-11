import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
}
interface Job {
  name?: string;
  outputs?: Record<string, string>;
  needs?: string[];
  if?: string;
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
const webE2e = parse(read('../.github/workflows/web-e2e.yml')) as Workflow;
const compose = parse(read('../docker-compose.yml')) as {
  services: Record<string, { image?: string }>;
};
const pkg = JSON.parse(read('../package.json')) as { scripts: Record<string, string> };
// ~1.5x what each job needs, measured as the ci.yml comments say (Vitest ~13 min, Rust ~12.5 min).
const INTEGRATION_JOBS = [
  { id: 'integration', name: 'Integration', part: 'vitest', maxTimeoutMinutes: 20 },
  { id: 'integration-rust', name: 'Integration (Rust)', part: 'rust', maxTimeoutMinutes: 19 },
];
const WORKSPACE_PARENTS = ['apps', 'packages', 'services'];
// tsc --noEmit invocations across workspace typecheck scripts at the time of writing; a lower
// count means the directory walk is missing packages.
const MIN_TSC_INVOCATIONS = 19;

describe('changes jobs fetch only the paths they read', () => {
  const checkoutOf = (workflow: Workflow) =>
    workflow.jobs['changes']?.steps?.find((s) => s.uses?.startsWith('actions/checkout@'));

  // ci.yml: scripts/affected.mjs diffs against the base, so the changes job needs full history
  // (fetch-depth: 0) rather than a blobless sparse checkout.
  it('ci.yml checks out with full history so affected.mjs can diff against the base', () => {
    expect(checkoutOf(ci)?.with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
  });

  // infra.yml: dorny/paths-filter with inline filters reads no files (API on pull_request, git
  // objects on push).
  it('infra.yml checks out blobless with an exact non-cone sparse list', () => {
    expect(checkoutOf(infraWorkflow)?.with).toEqual({
      filter: 'blob:none',
      'sparse-checkout': '.github/workflows/infra.yml',
      'sparse-checkout-cone-mode': false,
    });
  });

  it('web-e2e.yml checks out blobless with an exact non-cone sparse list', () => {
    expect(checkoutOf(webE2e)?.with).toEqual({
      filter: 'blob:none',
      'sparse-checkout': '.github/workflows/web-e2e.yml',
      'sparse-checkout-cone-mode': false,
    });
  });
});

// The pull_request checkout is GitHub's merge of the PR into the current base branch. The event's
// pull_request.base.sha can be older than that base, and diffing against it counts every later
// commit on the base branch as a change of the PR (a README-only PR then ran the full suite).
describe('ci.yml scopes a pull request to its own changes', () => {
  const step = ci.jobs['changes']?.steps?.find((s) => s.name === 'Compute affected packages');

  it('diffs the merge commit against its first parent', () => {
    expect(step?.run).toContain('args=(--base HEAD^1)');
  });

  it('runs everything when the checkout is not a merge commit', () => {
    expect(step?.run).toContain(
      'if [ "$EVENT_NAME" = pull_request ] && git rev-parse --verify -q HEAD^2 >/dev/null; then',
    );
  });

  it('does not read the event base sha', () => {
    expect(JSON.stringify(step)).not.toContain('pull_request.base.sha');
  });
});

describe('web-e2e.yml runs Playwright only for changes that reach the web app', () => {
  const changes = webE2e.jobs['changes'];
  const filterStep = changes?.steps?.find((s) => s.uses?.startsWith('dorny/paths-filter@'));
  const filters = parse(String(filterStep?.with?.['filters'])) as Record<string, string[]>;
  const resolve = changes?.steps?.find((s) => s.name === 'Resolve outputs');
  const on = webE2e.on as Record<string, unknown>;

  it.each(['playwright', 'playwright-visual'])(
    '%s waits for the changes job and its e2e output',
    (id) => {
      expect(webE2e.jobs[id]?.needs).toEqual(['changes']);
      expect(webE2e.jobs[id]?.if).toBe("needs.changes.outputs.e2e == 'true'");
    },
  );

  it('filters on the web app, the packages it builds and imports, the manifests and CI files', () => {
    expect(filters['e2e']).toEqual([
      'apps/web-app/**',
      'packages/**',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'package.json',
      'tsconfig.base.json',
      '.github/actions/**',
      '.github/workflows/web-e2e.yml',
    ]);
  });

  it('takes the e2e output from the resolve step, which reads the filter', () => {
    expect(changes?.outputs?.['e2e']).toBe('${{ steps.out.outputs.e2e }}');
    expect(resolve?.env?.['E2E']).toBe('${{ steps.filter.outputs.e2e }}');
  });

  // A later push to main cancels the earlier run (cancel-in-progress), and its filter sees only
  // its own commits, so the nightly run is what covers a web change on main.
  it('runs everything nightly and on manual dispatch, on main only', () => {
    expect(on).toHaveProperty('schedule');
    expect(on).toHaveProperty('workflow_dispatch');
    expect(resolve?.run).toContain(
      'if [ "$EVENT" = schedule ] || [ "$EVENT" = workflow_dispatch ]; then',
    );
    expect(resolve?.run).toContain(
      'if [ "$GITHUB_REF" = refs/heads/main ]; then E2E=true; else E2E=false; fi',
    );
  });

  it('is path-filtered by the changes job, not workflow-level paths', () => {
    expect(webE2e.on.pull_request ?? {}).not.toHaveProperty('paths');
  });
});

describe('ci.yml integration split', () => {
  it('runs every integration part in exactly one job', () => {
    const parts = Object.values(ci.jobs)
      .map((j) => j.env?.['INTEGRATION_PART'])
      .filter((p) => p !== undefined);
    expect(parts.sort()).toEqual(['rust', 'vitest']);
  });

  it('gives the Vitest half its Temporal test server', () => {
    expect(ci.jobs['integration']?.env).toHaveProperty('TEMPORAL_TEST_SERVER');
  });

  it('sets up Rust in the Vitest half before the egress gate e2e suite runs', () => {
    const steps = ci.jobs['integration']?.steps ?? [];
    const rustAt = steps.findIndex((s) => s.uses === './.github/actions/setup-rust');
    const testsAt = steps.findIndex((s) => s.run === 'pnpm test:integration');
    expect(rustAt).toBeGreaterThanOrEqual(0);
    expect(rustAt).toBeLessThan(testsAt);
  });

  it('is path-filtered by the changes job, not workflow-level paths', () => {
    expect(ci.on.pull_request ?? {}).not.toHaveProperty('paths');
  });

  it('has the root script and README docs', () => {
    expect(pkg.scripts['test:integration']).toBeTruthy();
    expect(read('../README.md')).toContain('pnpm test:integration');
  });
});

describe.each(INTEGRATION_JOBS)('ci.yml $name job', ({ id, name, part, maxTimeoutMinutes }) => {
  const job = ci.jobs[id];

  it('has the changes and integration jobs', () => {
    expect(ci.jobs['changes']).toBeDefined();
    expect(job).toBeDefined();
  });

  it('has its name and a bounded timeout', () => {
    expect(job?.name).toBe(name);
    expect(job?.['timeout-minutes']).toBeLessThanOrEqual(maxTimeoutMinutes);
  });

  it('waits only for the changes filter, not the TypeScript job', () => {
    expect(job?.needs).toEqual(['changes']);
    expect(job?.if).toBe("needs.changes.outputs.integration == 'true'");
  });

  it('uses the same postgres image as docker-compose', () => {
    expect(job?.services?.['postgres']?.image).toBe(compose.services['postgres']?.image);
  });

  it('sets its integration part and runs pnpm test:integration', () => {
    expect(job?.env).toHaveProperty('DATABASE_URL');
    expect(job?.env?.['INTEGRATION_PART']).toBe(part);
    expect(job?.steps?.some((s) => s.run === 'pnpm test:integration')).toBe(true);
  });
});

describe('ci.yml integration split', () => {
  it('runs every integration part in exactly one job', () => {
    const parts = Object.values(ci.jobs)
      .map((j) => j.env?.['INTEGRATION_PART'])
      .filter((p) => p !== undefined);
    expect(parts.sort()).toEqual(['rust', 'vitest']);
  });

  it('gives the Vitest half its Temporal test server', () => {
    expect(ci.jobs['integration']?.env).toHaveProperty('TEMPORAL_TEST_SERVER');
  });

  it('sets up Rust in the Vitest half before the egress gate e2e suite runs', () => {
    const steps = ci.jobs['integration']?.steps ?? [];
    const rustAt = steps.findIndex((s) => s.uses === './.github/actions/setup-rust');
    const testsAt = steps.findIndex((s) => s.run === 'pnpm test:integration');
    expect(rustAt).toBeGreaterThanOrEqual(0);
    expect(rustAt).toBeLessThan(testsAt);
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
