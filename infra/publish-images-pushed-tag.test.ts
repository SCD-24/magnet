import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { readPushedTag } from '../deploy/ci/merge-images.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const REPOSITORY = 'ghcr.io/scd-24/magnet-migrator';
const SHA_TAG = `sha-${'f'.repeat(40)}`;
const REFERENCE = `${REPOSITORY}:${SHA_TAG}`;
const NOT_FOUND = `ERROR: ${REFERENCE}: not found`;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-pushed-tag-'));
  dirs.push(dir);
  return dir;
};

const indexOf = (...architectures: string[]): string =>
  JSON.stringify({
    manifests: architectures.map((architecture) => ({ platform: { os: 'linux', architecture } })),
  });

describe('readPushedTag', () => {
  const registry = (answers: (string | { stderr: string })[]) => {
    const waits: number[] = [];
    let tries = 0;
    const inspect = (): string => {
      const answer = answers[Math.min(tries, answers.length - 1)] as string | { stderr: string };
      tries += 1;
      if (typeof answer === 'string') return answer;
      throw Object.assign(new Error('Command failed: docker'), answer);
    };
    const read = () => readPushedTag(REFERENCE, inspect, (ms: number) => waits.push(ms));
    return { read, waits, tries: () => tries };
  };

  it('returns the first answer without waiting', () => {
    const fake = registry(['index']);
    expect(fake.read()).toBe('index');
    expect(fake.waits).toEqual([]);
  });

  it('returns the index of a tag that appears on the last try', () => {
    const missing = { stderr: NOT_FOUND };
    const fake = registry([missing, missing, missing, missing, missing, 'index']);
    expect(fake.read()).toBe('index');
    expect(fake.waits).toEqual([1000, 2000, 4000, 8000, 16000]);
  });

  it('fails after six tries when the tag never appears', () => {
    const fake = registry([{ stderr: NOT_FOUND }]);
    expect(fake.read).toThrow(`${REFERENCE} is still not found after 6 tries`);
    expect(fake.tries()).toBe(6);
    expect(fake.waits).toHaveLength(5);
  });

  it.each([
    'unauthorized: denied',
    'ERROR: unexpected status: 500 Internal Server Error',
    'ERROR: ghcr.io/scd-24/magnet-other:v1.2.3: not found',
    '',
  ])('fails at once on any other error: "%s"', (stderr) => {
    const fake = registry([{ stderr }]);
    expect(fake.read).toThrow(
      `cannot read ${REFERENCE} after the push: ${stderr || 'Command failed: docker'}`,
    );
    expect(fake.tries()).toBe(1);
    expect(fake.waits).toEqual([]);
  });

  it('stops retrying when a later try answers with another error', () => {
    const fake = registry([{ stderr: NOT_FOUND }, { stderr: 'unauthorized: denied' }]);
    expect(fake.read).toThrow('unauthorized: denied');
    expect(fake.tries()).toBe(2);
  });
});

describe('merge-images.mjs after the push', () => {
  const push = (tag: string, index: string, missesAfterPush: number, readError = '') => {
    const dir = scratch();
    const digests = scratch();
    for (const [slug, c] of [
      ['amd64', 'a'],
      ['arm64', 'b'],
    ] as const) {
      const images = {
        migrator: { repository: REPOSITORY, digest: `sha256:${c.repeat(64)}` },
      };
      writeFileSync(
        join(digests, `${slug}.json`),
        JSON.stringify({ platform: `linux/${slug}`, images }),
      );
    }
    writeFileSync(join(dir, 'index.json'), index);
    writeFileSync(
      join(dir, 'docker'),
      [
        '#!/bin/sh',
        'echo "$3" >>"$FAKE_DIR/calls.log"',
        'if [ "$3" = create ]; then exit 0; fi',
        'if grep -q create "$FAKE_DIR/calls.log"; then',
        '  if [ -n "$FAKE_READ_ERROR" ]; then echo "$FAKE_READ_ERROR" >&2; exit 1; fi',
        '  echo miss >>"$FAKE_DIR/reads.log"',
        '  if [ "$(wc -l <"$FAKE_DIR/reads.log")" -gt "$FAKE_MISSES" ]; then',
        '    cat "$FAKE_DIR/index.json"; exit 0',
        '  fi',
        'fi',
        'echo "ERROR: $4: not found" >&2; exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const result = spawnSync(
      process.execPath,
      ['deploy/ci/merge-images.mjs', '--tag', tag, '--digests', digests],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env['PATH'] ?? ''}`,
          FAKE_DIR: dir,
          FAKE_MISSES: String(missesAfterPush),
          FAKE_READ_ERROR: readError,
        },
      },
    );
    const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n');
    return { ...result, calls };
  };

  it('reads a slow tag again, without pushing it again', () => {
    const r = push(SHA_TAG, indexOf('amd64', 'arm64'), 1);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(['create', 'inspect', 'inspect']);
    expect(r.stdout).toContain(`${REFERENCE} is not visible yet`);
  });

  it('asks only once whether a release tag is free before the push', () => {
    const r = push('v1.2.3', indexOf('amd64', 'arm64'), 0);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(['inspect', 'create', 'inspect']);
  });

  it('fails at once when the pushed tag lacks a platform', () => {
    const r = push(SHA_TAG, indexOf('amd64'), 0);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lacks linux/arm64 after the merge');
    expect(r.calls).toEqual(['create', 'inspect']);
  });

  it('fails at once, without pushing again, when the registry refuses the read', () => {
    const refusal = 'ERROR: unexpected status: 401 Unauthorized';
    const r = push(SHA_TAG, indexOf('amd64', 'arm64'), 0, refusal);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`cannot read ${REFERENCE} after the push: ${refusal}`);
    expect(r.calls).toEqual(['create', 'inspect']);
  });
});
