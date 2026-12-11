import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// Guards the GitHub Actions hardening: no persisted checkout token, no PR-controlled value pasted
// into a shell line, pinned actions, read-only default token, and a fixed list of write scopes.

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  permissions?: Record<string, string>;
  uses?: string;
  steps?: Step[];
}
interface Workflow {
  permissions?: Record<string, string>;
  on: Record<string, unknown> | string | string[];
  jobs: Record<string, Job>;
}
interface Action {
  runs: { steps?: Step[] };
}

const WORKFLOWS_DIR = '../.github/workflows/';
const ACTIONS_DIR = '../.github/actions/';
const workflowFiles = readdirSync(fileURLToPath(new URL(WORKFLOWS_DIR, import.meta.url)))
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();
const workflows = workflowFiles.map((file) => ({
  file,
  doc: parse(read(WORKFLOWS_DIR + file)) as Workflow,
}));
const actions = readdirSync(fileURLToPath(new URL(ACTIONS_DIR, import.meta.url)))
  .sort()
  .map((dir) => ({
    file: `actions/${dir}/action.yml`,
    doc: parse(read(`${ACTIONS_DIR}${dir}/action.yml`)) as Action,
  }));

const MIN_WORKFLOWS = 9;
const SHA_PIN = /@[0-9a-f]{40}$/;
const CHECKOUT = 'actions/checkout@';
const PATHS_FILTER = 'dorny/paths-filter@';

/** Every step with the file and job it sits in; composite action steps use the job "(action)". */
const allSteps = (): { file: string; job: string; step: Step }[] => [
  ...workflows.flatMap(({ file, doc }) =>
    Object.entries(doc.jobs).flatMap(([job, j]) =>
      (j.steps ?? []).map((step) => ({ file, job, step })),
    ),
  ),
  ...actions.flatMap(({ file, doc }) =>
    (doc.runs.steps ?? []).map((step) => ({ file, job: '(action)', step })),
  ),
];

// The `changes` jobs keep the persisted token: dorny/paths-filter runs `git fetch origin <before
// sha>` on push events (src/main.ts and git.ts ensureRefAvailable at the pinned sha 0e4a8c6e) and
// that fetch needs the credential while the repository is private. They hold only
// contents: read and pull-requests: read and check out one file.
const TOKEN_KEEPING_JOBS = [
  'dev-all-smoke.yml#changes',
  'full-stack-e2e.yml#changes',
  'infra.yml#changes',
  'web-e2e.yml#changes',
];
const CHANGES_PERMISSIONS = { contents: 'read', 'pull-requests': 'read' };

// Expressions allowed inside a `run:` script; everything else must go through `env:`.
const ALLOWED_RUN_EXPRESSIONS = ['${{ github.sha }}', '${{ steps.build.outputs.digest }}'];

// Job-level write scopes, exactly as they are today.
const EXPECTED_WRITE_SCOPES: Record<string, string[]> = {
  'agent-vm-image.yml#build': ['packages'],
  'deploy.yml#build-images': ['packages'],
  'deploy.yml#apply-staging': ['id-token'],
  'deploy.yml#apply-prod': ['id-token'],
  'infra.yml#tofu-plan-staging': ['id-token', 'pull-requests'],
  'publish-images.yml#build': ['packages'],
  'publish-images.yml#merge': ['packages'],
};

describe('workflow hardening', () => {
  it('reads every workflow and both composite actions', () => {
    expect(workflows.length).toBeGreaterThanOrEqual(MIN_WORKFLOWS);
    expect(actions.length).toBeGreaterThanOrEqual(2);
  });

  it.each(workflows)('$file: top-level permissions are contents: read only', ({ doc }) => {
    expect(doc.permissions).toEqual({ contents: 'read' });
  });

  it.each(workflows)('$file: no pull_request_target or workflow_run trigger', ({ doc }) => {
    const triggers =
      typeof doc.on === 'string' ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(doc.on);
    expect(triggers).not.toContain('pull_request_target');
    expect(triggers).not.toContain('workflow_run');
  });

  it('pins every external action and reusable workflow to a 40-character commit sha', () => {
    const uses = [
      ...allSteps().map(({ file, job, step }) => ({ where: `${file}#${job}`, uses: step.uses })),
      ...workflows.flatMap(({ file, doc }) =>
        Object.entries(doc.jobs).map(([job, j]) => ({ where: `${file}#${job}`, uses: j.uses })),
      ),
    ].filter((u): u is { where: string; uses: string } => u.uses !== undefined);
    expect(uses.length).toBeGreaterThan(0);
    const unpinned = uses.filter(
      (u) => !u.uses.startsWith('./') && !SHA_PIN.test(u.uses.split(' ')[0] ?? ''),
    );
    expect(unpinned).toEqual([]);
  });

  it('checks out with persist-credentials: false, except the four changes jobs', () => {
    const checkouts = allSteps().filter(({ step }) => step.uses?.startsWith(CHECKOUT));
    expect(checkouts.length).toBeGreaterThan(0);
    const persisting = checkouts
      .filter(({ step }) => step.with?.['persist-credentials'] !== false)
      .map(({ file, job }) => `${file}#${job}`);
    expect(persisting.sort()).toEqual(TOKEN_KEEPING_JOBS);
  });

  it.each(TOKEN_KEEPING_JOBS)(
    '%s keeps the token for dorny/paths-filter with read-only scopes',
    (key) => {
      const [file, jobId] = key.split('#') as [string, string];
      const job = workflows.find((w) => w.file === file)?.doc.jobs[jobId];
      expect(job?.steps?.some((s) => s.uses?.startsWith(PATHS_FILTER))).toBe(true);
      expect(job?.permissions).toEqual(CHANGES_PERMISSIONS);
    },
  );

  it('puts no expression in a run script except the allowed ones', () => {
    const found = allSteps()
      .filter(({ step }) => step.run !== undefined)
      .flatMap(({ file, job, step }) =>
        [...(step.run ?? '').matchAll(/\$\{\{[\s\S]*?\}\}/g)].map((m) => ({
          where: `${file}#${job}`,
          expression: m[0].replace(/\s+/g, ' '),
        })),
      )
      .filter((e) => !ALLOWED_RUN_EXPRESSIONS.includes(e.expression));
    expect(found).toEqual([]);
  });

  it('grants job-level write scopes only where they are today', () => {
    const actual: Record<string, string[]> = {};
    for (const { file, doc } of workflows) {
      for (const [jobId, job] of Object.entries(doc.jobs)) {
        const writes = Object.entries(job.permissions ?? {})
          .filter(([, level]) => level === 'write')
          .map(([scope]) => scope)
          .sort();
        if (writes.length > 0) actual[`${file}#${jobId}`] = writes;
      }
    }
    expect(actual).toEqual(EXPECTED_WRITE_SCOPES);
  });
});

// A job that `needs: changes` and is skipped reports "skipped", which a required check counts as a
// pass. So a scheduled or manual run must switch every gated job on whatever the ref is, or a
// manual run on a branch passes without running anything. These tests run each workflow's
// "Resolve outputs" script in bash, the way the runner does.
const GATED_WORKFLOWS = ['dev-all-smoke.yml', 'full-stack-e2e.yml', 'infra.yml', 'web-e2e.yml'];

/** Runs the resolve script for one event and ref; every filter output is set to `filter`. */
const resolveOutputs = (
  file: string,
  event: string,
  ref: string,
  filter: string,
): Record<string, string> => {
  const step = workflows
    .find((w) => w.file === file)
    ?.doc.jobs['changes']?.steps?.find((s) => s.name === 'Resolve outputs');
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
  for (const name of Object.keys(step?.env ?? {})) env[name] = filter;
  const outFile = join(mkdtempSync(join(tmpdir(), 'resolve-')), 'out');
  const result = spawnSync('bash', ['-e', '-c', step?.run ?? 'exit 1'], {
    env: { ...env, EVENT: event, GITHUB_REF: ref, GITHUB_OUTPUT: outFile },
  });
  expect(result.status, String(result.stderr)).toBe(0);
  return Object.fromEntries(
    readFileSync(outFile, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.split('=') as [string, string]),
  );
};

describe.each(GATED_WORKFLOWS)('%s changes job gating', (file) => {
  const refs = ['refs/heads/main', 'refs/heads/feature/x', 'refs/tags/v1.0.0'];

  it.each(['schedule', 'workflow_dispatch'])(
    '%s switches every gated job on, on any ref',
    (event) => {
      for (const ref of refs) {
        const outputs = resolveOutputs(file, event, ref, 'false');
        expect(Object.keys(outputs).length).toBeGreaterThan(0);
        expect(Object.values(outputs), `${event} on ${ref}`).toEqual(
          Object.keys(outputs).map(() => 'true'),
        );
      }
    },
  );

  it.each(['pull_request', 'push'])('%s follows the path filter', (event) => {
    const off = resolveOutputs(file, event, 'refs/heads/main', 'false');
    const on = resolveOutputs(file, event, 'refs/heads/main', 'true');
    expect(Object.values(off).every((v) => v === 'false')).toBe(true);
    expect(Object.values(on).every((v) => v === 'true')).toBe(true);
  });

  it('does not branch on the ref', () => {
    const step = workflows
      .find((w) => w.file === file)
      ?.doc.jobs['changes']?.steps?.find((s) => s.name === 'Resolve outputs');
    expect(step?.run).not.toContain('GITHUB_REF');
  });
});
