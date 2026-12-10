import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// deploy/ci/merge-images.mjs when a release tag (vX.Y.Z) already exists in the registry: run for real with a fake
// `docker` first on PATH. Nothing here proves what the real registry or `docker buildx imagetools` answers.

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

/** A digests directory for two images: amd64 digests are all 'a', arm64 all 'b'. */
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

describe('a release tag that already exists', () => {
  // A fake `docker` first on PATH: `imagetools inspect --raw REPO:v1.2.3` answers from FAKE_INSPECT (a file with
  // the index to print, or absent for "not found"); everything else is logged to FAKE_LOG and succeeds.
  const withFakeDocker = (inspect: object | null | { stderr: string }) => {
    const dir = scratch();
    const log = join(dir, 'calls.log');
    const index = join(dir, 'index.json');
    if (inspect !== null && !('stderr' in inspect)) writeFileSync(index, JSON.stringify(inspect));
    writeFileSync(
      join(dir, 'docker'),
      [
        '#!/bin/sh',
        'echo "$*" >>"$FAKE_LOG"',
        'case "$*" in *"imagetools create"*) touch "$FAKE_LOG.created";; esac',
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
  const indexOf = (...digests: string[]) => ({
    manifests: digests.map((digest, i) => ({
      digest,
      platform: { os: 'linux', architecture: i === 0 ? 'amd64' : 'arm64' },
    })),
  });

  it('is tagged when it does not exist yet', () => {
    const fake = withFakeDocker(null);
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create');
  });

  it('is left alone, and the run fails, when it holds different images', () => {
    const fake = withFakeDocker(indexOf(sha('c'), sha('d')));
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a release tag is never overwritten');
    expect(fake.calls()).not.toContain('imagetools create');
  });

  it('may be tagged again when it already holds exactly these images (a re-run)', () => {
    const fake = withFakeDocker(indexOf(sha('a'), sha('b')));
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
  });

  it('fails when the registry cannot say whether it exists', () => {
    const fake = withFakeDocker({ stderr: 'unauthorized: denied' });
    const r = push(fake.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot tell whether');
    expect(fake.calls()).not.toContain('imagetools create');
  });

  // The command line is part of the error message and holds the tag: a tag with 404 in it must not make every
  // failure look like "not found".
  it.each(['v1.2.404', 'v404.0.0', 'v1.0.0-rc.404'])(
    'fails on a registry error when the tag is %s (404 in the tag is no answer)',
    (tag) => {
      const fake = withFakeDocker({ stderr: '500 Internal Server Error' });
      const r = push(fake.env, tag);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('cannot tell whether');
      expect(fake.calls()).not.toContain('imagetools create');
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
    expect(fake.calls()).not.toContain('imagetools create');
  });

  it('treats a "manifest unknown" answer as free', () => {
    const fake = withFakeDocker({ stderr: 'ERROR: MANIFEST_UNKNOWN: manifest unknown' });
    const r = push(fake.env);
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create');
  });

  it('treats a tag with 404 in it as free when the registry says it is not found', () => {
    const fake = withFakeDocker(null);
    const r = push(fake.env, 'v1.2.404');
    expect(r.status, r.stderr).toBe(0);
    expect(fake.calls()).toContain('imagetools create');
  });
});
