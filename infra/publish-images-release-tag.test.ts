import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { sameManifests } from '../deploy/ci/merge-images.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-release-tag-'));
  dirs.push(dir);
  return dir;
};
const sha = (c: string): string => `sha256:${c.repeat(64)}`;
const REPOS = {
  'platform-api': 'ghcr.io/scd-24/magnet-platform-api',
  'web-app': 'ghcr.io/scd-24/magnet-web-app',
};

const files = (): string => {
  const dir = scratch();
  for (const [file, c, platform] of [
    ['digests-amd64.json', 'a', 'linux/amd64'],
    ['digests-arm64.json', 'b', 'linux/arm64'],
  ] as const) {
    const images = Object.fromEntries(
      Object.entries(REPOS).map(([name, repository]) => [name, { repository, digest: sha(c) }]),
    );
    writeFileSync(join(dir, file), JSON.stringify({ platform, images }));
  }
  return dir;
};

const indexOf = (...digests: string[]) => ({
  manifests: digests.map((digest, i) => ({
    digest,
    platform: { os: 'linux', architecture: i % 2 === 0 ? 'amd64' : 'arm64' },
  })),
});
const built = indexOf(sha('1'), sha('2'), sha('3'), sha('4'));

describe('sameManifests', () => {
  const same = (...digests: string[]) =>
    sameManifests(JSON.stringify(indexOf(...digests)), JSON.stringify(built));

  it('accepts the same manifests in another order', () => {
    expect(same(sha('4'), sha('3'), sha('2'), sha('1'))).toBe(true);
  });

  it('refuses a missing, an extra and a replaced manifest', () => {
    expect(same(sha('1'), sha('2'), sha('3'))).toBe(false);
    expect(same(sha('1'), sha('2'), sha('3'), sha('4'), sha('5'))).toBe(false);
    expect(same(sha('1'), sha('2'), sha('3'), sha('5'))).toBe(false);
  });

  it('refuses a tag that is a single image and not an index', () => {
    expect(sameManifests(JSON.stringify({ config: {} }), JSON.stringify(built))).toBe(false);
  });

  it('refuses two answers that list no manifest digest', () => {
    for (const answer of [{ config: {} }, { manifests: [] }, { manifests: [{}] }]) {
      expect(sameManifests(JSON.stringify(answer), JSON.stringify(answer))).toBe(false);
    }
    expect(sameManifests(JSON.stringify({ config: {} }), '5')).toBe(false);
  });
});

describe('a release tag that already exists', () => {
  const withFakeDocker = (inspect: object | null | { stderr: string }, dryRunError = '') => {
    const dir = scratch();
    const log = join(dir, 'calls.log');
    const index = join(dir, 'index.json');
    if (inspect !== null && !('stderr' in inspect)) writeFileSync(index, JSON.stringify(inspect));
    writeFileSync(
      join(dir, 'docker'),
      [
        '#!/bin/sh',
        'echo "$*" >>"$FAKE_LOG"',
        'case "$*" in',
        '  *"imagetools create --dry-run"*)',
        '    if [ -n "$FAKE_DRY_RUN_ERROR" ]; then echo "$FAKE_DRY_RUN_ERROR" >&2; exit 1; fi',
        '    echo "$FAKE_BUILT"; exit 0;;',
        '  *"imagetools create"*) touch "$FAKE_LOG.created";;',
        'esac',
        'case "$*" in',
        '  *"imagetools inspect"*":v"*)',
        '    if [ -n "$FAKE_STDERR" ] && [ ! -f "$FAKE_LOG.created" ]; then echo "$FAKE_STDERR" >&2; exit 1; fi',
        '    if [ -f "$FAKE_INDEX" ]; then cat "$FAKE_INDEX"; exit 0; fi',
        '    if [ -f "$FAKE_LOG.created" ]; then echo \'{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}\'; exit 0; fi',
        '    echo "ERROR: $4: not found" >&2; exit 1;;',
        '  *"imagetools inspect"*) echo \'{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}\';;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env['PATH'] ?? ''}`,
      FAKE_LOG: log,
      FAKE_INDEX: index,
      FAKE_BUILT: JSON.stringify(built),
      FAKE_DRY_RUN_ERROR: dryRunError,
      FAKE_STDERR: inspect !== null && 'stderr' in inspect ? inspect.stderr : '',
    };
    const calls = () => {
      try {
        return readFileSync(log, 'utf8');
      } catch {
        return '';
      }
    };
    return { env, calls };
  };
  const push = (env: NodeJS.ProcessEnv, tag = 'v1.2.3') =>
    spawnSync(
      process.execPath,
      ['deploy/ci/merge-images.mjs', '--tag', tag, '--digests', files()],
      { cwd: root, encoding: 'utf8', env },
    );

  it('is tagged when it does not exist yet', () => {
    const fake = withFakeDocker(null);
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create --tag');
    expect(fake.calls()).not.toContain('--dry-run');
  });

  it('is left alone, and the run fails, when it holds different images', () => {
    const fake = withFakeDocker(indexOf(sha('1'), sha('2'), sha('3'), sha('5')));
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a release tag is never overwritten');
    expect(fake.calls()).not.toContain('imagetools create --tag');
  });

  it('may be tagged again when it already holds exactly these images (a re-run)', () => {
    const fake = withFakeDocker(built);
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
    for (const repository of Object.values(REPOS)) {
      const sources = `${repository}@${sha('a')} ${repository}@${sha('b')}`;
      expect(fake.calls()).toContain(`buildx imagetools create --dry-run ${sources}\n`);
      expect(fake.calls()).toContain(`imagetools create --tag ${repository}:v1.2.3 ${sources}\n`);
    }
  });

  it('is left alone, and the run fails, when the images of this run cannot be read', () => {
    const fake = withFakeDocker(built, 'unauthorized: denied');
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unauthorized: denied');
    expect(fake.calls()).not.toContain('imagetools create --tag');
  });

  it('fails when the registry cannot say whether it exists', () => {
    const fake = withFakeDocker({ stderr: 'unauthorized: denied' });
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot tell whether');
    expect(fake.calls()).not.toContain('imagetools create --tag');
  });

  it.each(['v1.2.404', 'v404.0.0', 'v1.0.0-rc.404'])(
    'fails on a registry error when the tag is %s (404 in the tag is no answer)',
    (tag) => {
      const fake = withFakeDocker({ stderr: '500 Internal Server Error' });
      const r = push(fake.env, tag);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('cannot tell whether');
      expect(fake.calls()).not.toContain('imagetools create --tag');
    },
  );

  it.each([
    'exec: "docker-credential-desktop": executable file not found in $PATH',
    'error: not found',
    'HTTP 404',
    'ERROR: ghcr.io/scd-24/magnet-other:v1.2.3: not found',
  ])('fails when the error is not the "not found" of this image tag: %s', (stderr) => {
    const fake = withFakeDocker({ stderr });
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot tell whether');
    expect(fake.calls()).not.toContain('imagetools create --tag');
  });

  it('treats a "manifest unknown" answer as free', () => {
    const fake = withFakeDocker({ stderr: 'ERROR: MANIFEST_UNKNOWN: manifest unknown' });
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create --tag');
  });

  it('treats a tag with 404 in it as free when the registry says it is not found', () => {
    const fake = withFakeDocker(null);
    const r = push(fake.env, 'v1.2.404');
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create --tag');
  });
});
