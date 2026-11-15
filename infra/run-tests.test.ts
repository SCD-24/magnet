import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  affectedCommands,
  e2eEnv,
  groupByRunner,
  isEntry,
  isNodeTestFile,
} from '../scripts/run-tests.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webApp = resolve(root, 'apps/web-app');

describe('groupByRunner', () => {
  it('sends Playwright specs to the web-app test:e2e:shards script', () => {
    expect(groupByRunner(['apps/web-app/e2e/settings-tabs.spec.ts'])).toEqual([
      { dir: webApp, script: 'test:e2e:shards', files: ['e2e/settings-tabs.spec.ts'] },
    ]);
  });

  it('keeps src tests and the jest run-shards test on the jest script', () => {
    expect(
      groupByRunner([
        'apps/web-app/src/settings/WebSearchRow.test.tsx',
        'apps/web-app/e2e/run-shards.test.ts',
      ]),
    ).toEqual([
      {
        dir: webApp,
        script: 'test',
        files: ['src/settings/WebSearchRow.test.tsx', 'e2e/run-shards.test.ts'],
      },
    ]);
  });

  it('groups a service file under its own package and the test script', () => {
    expect(groupByRunner(['services/agent-registry/src/x.test.ts'])).toEqual([
      { dir: resolve(root, 'services/agent-registry'), script: 'test', files: ['src/x.test.ts'] },
    ]);
  });

  it('separates specs and jest files of the same package', () => {
    const groups = groupByRunner(['apps/web-app/e2e/a.spec.ts', 'apps/web-app/src/b.test.ts']);
    expect(groups.map((g) => g.script).sort()).toEqual(['test', 'test:e2e:shards']);
  });
});

describe('isNodeTestFile', () => {
  it('is true only for a test file no workspace package owns', () => {
    expect(isNodeTestFile('scripts/affected.test.mjs')).toBe(true);
    expect(isNodeTestFile('infra/gate.test.ts')).toBe(false);
    expect(isNodeTestFile('scripts/affected.mjs')).toBe(false);
  });
});

describe('affectedCommands', () => {
  const PACKAGES_AT_ONCE = 3;

  it('filters pnpm to the affected packages and cargo to the affected crates', () => {
    const commands = affectedCommands(
      { pnpm: ['@magnet/db', '@magnet/infra'], cargo: ['exec-token'] },
      PACKAGES_AT_ONCE,
    );
    expect(commands).toEqual([
      {
        cmd: 'pnpm',
        args: [
          '--filter',
          '@magnet/db',
          '--filter',
          '@magnet/infra',
          '--if-present',
          '--workspace-concurrency=3',
          'run',
          'test',
        ],
      },
      { cmd: 'cargo', args: ['test', '-p', 'exec-token'] },
    ]);
  });

  it('leaves out a half with nothing affected', () => {
    expect(affectedCommands({ pnpm: [], cargo: ['exec-token'] }).map((c) => c.cmd)).toEqual([
      'cargo',
    ]);
    expect(affectedCommands({ pnpm: [], cargo: [] })).toEqual([]);
  });
});

describe('e2eEnv', () => {
  it('defaults E2E_PORT_BASE when the caller has not set it', () => {
    expect(e2eEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin', E2E_PORT_BASE: '47300' });
  });

  it('keeps the E2E_PORT_BASE the caller set', () => {
    expect(e2eEnv({ E2E_PORT_BASE: '4110' })).toEqual({ E2E_PORT_BASE: '4110' });
  });
});

describe('isEntry', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A real dir holding a.mjs and b.mjs, plus a symlink to that dir. */
  function fixture() {
    const base = mkdtempSync(join(tmpdir(), 'is-entry-'));
    dirs.push(base);
    const real = join(base, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'a.mjs'), '');
    writeFileSync(join(real, 'b.mjs'), '');
    const link = join(base, 'link');
    symlinkSync(real, link);
    return { real, link };
  }

  it('is true for the module file reached through a symlinked directory', () => {
    const { real, link } = fixture();
    const moduleUrl = pathToFileURL(join(real, 'a.mjs')).href;
    expect(isEntry(join(link, 'a.mjs'), moduleUrl)).toBe(true);
    expect(isEntry(join(real, 'a.mjs'), moduleUrl)).toBe(true);
  });

  it('is false for an unrelated file or a missing argv path', () => {
    const { real, link } = fixture();
    const moduleUrl = pathToFileURL(join(real, 'a.mjs')).href;
    expect(isEntry(join(link, 'b.mjs'), moduleUrl)).toBe(false);
    expect(isEntry(undefined, moduleUrl)).toBe(false);
  });
});
