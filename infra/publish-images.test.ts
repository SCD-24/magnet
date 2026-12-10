import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// .github/workflows/publish-images.yml and image-smoke.yml (read as data), and the helper scripts they call:
// deploy/ci/collect-digests.mjs and deploy/ci/merge-images.mjs (run for real, with no registry). Nothing here proves
// that GitHub runs the workflow, that the arm64 runner label exists for this repository, or what the registry does.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(`${root}${rel}`, 'utf8');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  'runs-on': string;
  permissions?: Record<string, string>;
  strategy?: { matrix: { include: { platform: string; runner: string; slug: string }[] } };
  steps: Step[];
}
interface Workflow {
  on: {
    push?: { branches?: string[]; tags?: string[] };
    pull_request?: { paths: string[] };
  };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}
const workflow = (file: string): Workflow => parse(read(`.github/workflows/${file}`)) as Workflow;

describe('publish-images.yml', () => {
  const wf = workflow('publish-images.yml');
  const text = read('.github/workflows/publish-images.yml');
  const build = wf.jobs['build'] as Job;
  const merge = wf.jobs['merge'] as Job;

  it('runs on main and v* tags, never on pull requests', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(wf.on.push?.branches).toEqual(['main']);
    expect(wf.on.push?.tags).toEqual(['v*']);
    expect(build.if).toContain("github.ref == 'refs/heads/main'");
    expect(build.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(build.if).toContain("github.repository_owner == 'SCD-24'");
  });

  it('keeps the token read-only except in the two jobs that push, which add packages: write only', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(build.permissions).toEqual({ contents: 'read', packages: 'write' });
    expect(merge.permissions).toEqual({ contents: 'read', packages: 'write' });
    expect(Object.keys(wf.jobs).sort()).toEqual(['build', 'merge']);
  });

  it('builds amd64 on x86 and arm64 on a native arm runner, and merges only after both pass', () => {
    const include = build.strategy?.matrix.include ?? [];
    expect(include.map((m) => m.platform)).toEqual(['linux/amd64', 'linux/arm64']);
    expect(include[0]?.runner).toBe('ubuntu-latest');
    expect(include[1]?.runner).toBe('ubuntu-24.04-arm');
    expect(merge.needs).toBe('build');
    expect(merge.if).toBeUndefined();
  });

  it('pins every action to a commit sha and never persists the checkout token', () => {
    const steps = [...build.steps, ...merge.steps];
    for (const step of steps) {
      if (step.uses === undefined || step.uses.startsWith('./')) continue;
      expect(step.uses, step.name).toMatch(/@[0-9a-f]{40}( #.*)?$/);
    }
    for (const step of steps.filter((s) => s.uses?.startsWith('actions/checkout@'))) {
      expect(step.with?.['persist-credentials']).toBe(false);
    }
  });

  it('bakes the --publish definition for one platform, pushes by digest, and smoke-tests the pushed web-app image', () => {
    const runs = build.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('node deploy/ci/list-images.mjs --publish >bake.json');
    expect(runs).toContain('docker buildx bake --file bake.json --set "*.platform=$PLATFORM"');
    expect(runs).toContain('--metadata-file meta.json');
    const smoke = build.steps.find((s) => s.run?.includes('smoke-web-image.sh'));
    expect(smoke?.run).toContain('.images["web-app"]');
    expect(smoke?.run).toContain('"@" + .digest');
    const order = build.steps.map((s) => s.name);
    expect(order.indexOf('Build and push by digest')).toBeLessThan(
      order.indexOf('Smoke test the web-app image'),
    );
    expect(order.indexOf('Smoke test the web-app image')).toBeLessThan(
      order.indexOf('Upload digests'),
    );
  });

  it('puts no ${{ }} expression in a run script, and never mentions a secret except the login', () => {
    for (const step of [...build.steps, ...merge.steps]) {
      expect(step.run ?? '', step.name).not.toContain('${{');
    }
    expect(text.match(/secrets\.[A-Z_]+/g)).toEqual([
      'secrets.GITHUB_TOKEN',
      'secrets.GITHUB_TOKEN',
    ]);
    for (const step of [...build.steps, ...merge.steps].filter((s) => s.run)) {
      expect(step.run, step.name).not.toMatch(/GITHUB_TOKEN|set -x|--password/);
    }
  });

  it('passes the ref name as one --tag value of its own, never joined into a comma list; never latest or dev', () => {
    const tags = merge.steps.find((s) => s.name === 'Merge and tag');
    expect(tags?.run).toContain('args=(--tag "sha-$GIT_SHA")');
    expect(tags?.run).toContain('args+=(--tag "$REF_NAME")');
    expect(tags?.run).toContain('merge-images.mjs "${args[@]}" --digests digests');
    for (const step of merge.steps) expect(step.run ?? '', step.name).not.toMatch(/--tags|\$tags/);
    expect(text).not.toMatch(/:latest|:dev\b|type=raw,value=latest/);
  });

  it('logs in to ghcr only just before the push, after every step that loads node_modules', () => {
    const order = build.steps.map((s) => s.name);
    const login = order.indexOf('Log in to ghcr');
    expect(login).toBe(order.indexOf('Build and push by digest') - 1);
    expect(login).toBeGreaterThan(order.indexOf('Bake definition'));
    expect(build.steps.filter((s) => s.uses?.startsWith('docker/login-action@'))).toHaveLength(1);
  });

  it('serialises runs of one commit without cancelling a publish in progress', () => {
    const concurrency = (wf as unknown as { concurrency: Record<string, unknown> }).concurrency;
    expect(concurrency['cancel-in-progress']).toBe(false);
    expect(String(concurrency['group'])).toContain('github.sha');
  });
});

describe('image-smoke.yml', () => {
  const wf = workflow('image-smoke.yml');
  const job = wf.jobs['web-app'] as Job;

  it('runs on pull requests that change the image, read-only, building without pushing', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toBeUndefined();
    expect(wf.on.pull_request?.paths).toContain('deploy/docker/web-app.Dockerfile');
    expect(wf.on.pull_request?.paths).toContain('deploy/ci/smoke-web-image.sh');
    const buildStep = job.steps.find((s) => s.uses?.startsWith('docker/build-push-action@'));
    expect(buildStep?.with?.['push']).toBe(false);
    expect(buildStep?.with?.['load']).toBe(true);
    expect(job.steps.some((s) => s.uses?.startsWith('docker/login-action@'))).toBe(false);
    expect(job.steps.at(-1)?.run).toBe('bash deploy/ci/smoke-web-image.sh magnet-web-app:smoke');
  });
});

describe('deploy/ci/smoke-web-image.sh', () => {
  const script = read('deploy/ci/smoke-web-image.sh');

  it('runs every container without a network, and the server one the way the chart does', () => {
    const runs = script
      .split('\n')
      .filter((l) => /docker run/.test(l) && !l.trimStart().startsWith('#'));
    expect(runs.length).toBe(2);
    for (const line of runs) expect(line).toContain('--network none');
    expect(script).toContain(
      '--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges',
    );
    expect(script).not.toMatch(/docker (pull|login)|curl[^\n]*https?:\/\/(?!127\.0\.0\.1)/);
  });
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-publish-'));
  dirs.push(dir);
  return dir;
};

const sha = (c: string): string => `sha256:${c.repeat(64)}`;
const REPOS = {
  'platform-api': 'ghcr.io/scd-24/magnet-platform-api',
  'web-app': 'ghcr.io/scd-24/magnet-web-app',
};

describe('deploy/ci/collect-digests.mjs', () => {
  const bake = {
    group: { default: { targets: ['platform-api', 'web-app'] } },
    target: Object.fromEntries(
      Object.entries(REPOS).map(([name, repo]) => [
        name,
        { output: [`type=image,name=${repo},push-by-digest=true,name-canonical=true,push=true`] },
      ]),
    ),
  };
  const run = (metadata: unknown, platform = 'linux/arm64') => {
    const dir = scratch();
    writeFileSync(join(dir, 'bake.json'), JSON.stringify(bake));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(metadata));
    const r = spawnSync(
      process.execPath,
      [
        'deploy/ci/collect-digests.mjs',
        '--bake',
        join(dir, 'bake.json'),
        '--metadata',
        join(dir, 'meta.json'),
        '--platform',
        platform,
        '--out',
        join(dir, 'out.json'),
      ],
      { cwd: root, encoding: 'utf8' },
    );
    return { ...r, out: () => JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')) };
  };

  it('writes one digest per image of the group, with its repository', () => {
    const r = run({
      'platform-api': { 'containerimage.digest': sha('a') },
      'web-app': { 'containerimage.digest': sha('b') },
      'rust-bins': { 'containerimage.digest': sha('c') },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.out()).toEqual({
      platform: 'linux/arm64',
      images: {
        'platform-api': { repository: REPOS['platform-api'], digest: sha('a') },
        'web-app': { repository: REPOS['web-app'], digest: sha('b') },
      },
    });
  });

  it('fails, naming the image, when one has no digest or a malformed one', () => {
    const missing = run({ 'platform-api': { 'containerimage.digest': sha('a') } });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('web-app: the build recorded no image digest');
    const bad = run({
      'platform-api': { 'containerimage.digest': 'sha256:xyz' },
      'web-app': { 'containerimage.digest': sha('b') },
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('platform-api');
  });

  it('refuses a platform other than amd64 and arm64', () => {
    const r = run({}, 'linux/riscv64');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--platform must be');
  });
});

describe('deploy/ci/merge-images.mjs', () => {
  const files = (overrides: Record<string, unknown> = {}) => {
    const dir = scratch();
    mkdirSync(join(dir, 'digests-amd64'));
    const entry = (c: string, platform: string) => ({
      platform,
      images: Object.fromEntries(
        Object.entries(REPOS).map(([name, repository]) => [name, { repository, digest: sha(c) }]),
      ),
    });
    writeFileSync(
      join(dir, 'digests-amd64/digests-amd64.json'),
      JSON.stringify(entry('a', 'linux/amd64')),
    );
    writeFileSync(join(dir, 'digests-arm64.json'), JSON.stringify(entry('b', 'linux/arm64')));
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) rmSync(join(dir, name));
      else writeFileSync(join(dir, name), JSON.stringify(value));
    }
    return dir;
  };
  const merge = (...args: string[]) =>
    spawnSync(process.execPath, ['deploy/ci/merge-images.mjs', ...args], {
      cwd: root,
      encoding: 'utf8',
    });

  it('plans one merge per image from the digests of both platforms (dry run pushes nothing)', () => {
    const r = merge(
      '--tag',
      'v1.2.3',
      '--tag',
      'sha-' + 'f'.repeat(40),
      '--digests',
      files(),
      '--dry-run',
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'platform-api: v1.2.3, sha-' + 'f'.repeat(40) + ' <- linux/amd64 + linux/arm64',
    );
    expect(r.stdout).toContain('2 images, 2 tag(s) each (dry run: nothing pushed)');
  });

  it('does not merge when a platform is missing', () => {
    const r = merge(
      '--tag',
      'v1.2.3',
      '--digests',
      files({ 'digests-arm64.json': null }),
      '--dry-run',
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no digests for linux/arm64');
  });

  it('does not merge when one platform lacks an image', () => {
    const arm = {
      platform: 'linux/arm64',
      images: { 'web-app': { repository: REPOS['web-app'], digest: sha('b') } },
    };
    const r = merge(
      '--tag',
      'v1.2.3',
      '--digests',
      files({ 'digests-arm64.json': arm }),
      '--dry-run',
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('platform-api: no image for linux/arm64');
  });

  it('refuses a repository outside ghcr.io/<owner>/magnet-*, and a malformed digest', () => {
    const arm = (repository: string, digest: string) => ({
      platform: 'linux/arm64',
      images: {
        'platform-api': { repository, digest },
        'web-app': { repository: REPOS['web-app'], digest: sha('b') },
      },
    });
    const repo = merge(
      '--tag',
      'v1.2.3',
      '--digests',
      files({ 'digests-arm64.json': arm('docker.io/library/alpine', sha('b')) }),
      '--dry-run',
    );
    expect(repo.status).toBe(1);
    expect(repo.stderr).toContain('is not a magnet image repository');
    const digest = merge(
      '--tag',
      'v1.2.3',
      '--digests',
      files({ 'digests-arm64.json': arm(REPOS['platform-api'], 'sha256:123') }),
      '--dry-run',
    );
    expect(digest.status).toBe(1);
    expect(digest.stderr).toContain('bad digest');
  });

  it('accepts only release tags and sha-<commit> as tags: never latest, dev, a branch name or a shell word', () => {
    for (const tag of ['v1.2.3', 'v1.2.3-rc.1', 'sha-' + 'a'.repeat(40)]) {
      expect(merge('--tag', tag, '--check-tags').status, tag).toBe(0);
    }
    for (const tag of [
      'latest',
      'dev',
      'main',
      'v1',
      'v1.2',
      'sha-abc',
      'v1.2.3;rm -rf /',
      'V1.2.3',
      '',
    ]) {
      const r = merge('--tag', tag, '--check-tags');
      expect(r.status, tag).toBe(1);
    }
  });

  it('never splits a tag on commas: the git tag v9.9.9,v1.2.3 is refused as a whole, alone or with sha-<commit>', () => {
    const shaTag = 'sha-' + 'a'.repeat(40);
    for (const args of [
      ['--tag', 'v9.9.9,v1.2.3'],
      ['--tag', 'v9.9.9,v1.2.3', '--tag', shaTag],
      ['--tag', shaTag + ',v1.2.3'],
    ]) {
      const r = merge(...args, '--check-tags');
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr).toContain('is not a release tag');
      expect(r.stdout).not.toContain('tags ok');
    }
    const dry = merge('--tag', 'v9.9.9,v1.2.3', '--digests', files(), '--dry-run');
    expect(dry.status).toBe(1);
    expect(dry.stdout).not.toContain('platform-api');
  });

  it('refuses the old comma list (--tags) and more than one release tag per run', () => {
    const old = merge('--tags', 'v1.2.3', '--check-tags');
    expect(old.status).toBe(1);
    expect(old.stderr).toContain('--tags is gone');
    const two = merge('--tag', 'v1.2.3', '--tag', 'v1.2.4', '--check-tags');
    expect(two.status).toBe(1);
    expect(two.stderr).toContain('more than one release tag');
    expect(merge('--check-tags').stderr).toContain('no tags given');
  });
});
