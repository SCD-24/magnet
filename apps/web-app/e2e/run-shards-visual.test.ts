import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { main, parseVisualMode, planShards } from './run-shards.js';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

const cwd = '/work/web-app';

describe('E2E_VISUAL', () => {
  it('defaults to shards plus visual, and accepts all explicitly', () => {
    for (const env of [{}, { E2E_VISUAL: '' }, { E2E_VISUAL: 'all' }]) {
      const plan = planShards({ shards: 2, cwd, env });
      expect(plan.behavioural).toHaveLength(2);
      expect(plan.visual?.name).toBe('visual');
      expect(plan.visualMode).toBe('all');
    }
  });

  it('skip plans only the shards and the port block shrinks to the shards', () => {
    const plan = planShards({ shards: 3, cwd, env: { E2E_VISUAL: 'skip' } });
    expect(plan.visual).toBeNull();
    expect(plan.behavioural.map((r) => r.name)).toEqual(['shard-1', 'shard-2', 'shard-3']);
    expect(plan.warnings).toEqual([]);
    expect(() =>
      planShards({ shards: 1, cwd, env: { E2E_VISUAL: 'skip', E2E_PORT_BASE: '65534' } }),
    ).not.toThrow();
    expect(() =>
      planShards({ shards: 1, cwd, env: { E2E_VISUAL: 'all', E2E_PORT_BASE: '65534' } }),
    ).toThrow(/E2E_PORT_BASE/);
  });

  it('only plans just the visual run, on the first port pair and its own blob dir', () => {
    const plan = planShards({ shards: 3, cwd, env: { E2E_VISUAL: 'only' } });
    expect(plan.behavioural).toEqual([]);
    expect(plan.visual?.env.E2E_MOCK_PORT).toBe('4800');
    expect(plan.visual?.env.E2E_WEB_PORT).toBe('4801');
    expect(plan.visual?.env.PLAYWRIGHT_BLOB_OUTPUT_DIR).toContain('visual');
    expect(plan.visual?.args.filter((a) => a.startsWith('--project='))).toHaveLength(4);
    expect(plan.warnings).toEqual([]);
  });

  it('only still skips visual when file filters exclude it (nothing left to run)', () => {
    const plan = planShards({ cwd, args: ['e2e/smoke.spec.ts'], env: { E2E_VISUAL: 'only' } });
    expect(plan.visual).toBeNull();
    expect(plan.behavioural).toEqual([]);
  });

  it('parses and rejects unknown values', () => {
    expect(parseVisualMode(undefined)).toBe('all');
    expect(parseVisualMode('only')).toBe('only');
    expect(parseVisualMode('skip')).toBe('skip');
    for (const bad of ['yes', 'ONLY', ' ', 'none', '1']) {
      expect(() => parseVisualMode(bad)).toThrow(/E2E_VISUAL/);
      expect(() => planShards({ cwd, env: { E2E_VISUAL: bad } })).toThrow(/E2E_VISUAL/);
    }
  });
});

describe('main with E2E_VISUAL', () => {
  /** Fake playwright: every listing finds 4 tests; every run exits 0 and writes nothing. */
  function fakeSpawn(_cmd: string, args: string[]) {
    const out = args.includes('--list') ? ['Total: 4 tests in 1 file'] : [];
    const child = Object.assign(new EventEmitter(), {
      stdout: Readable.from(out.map((l) => `${l}\n`)),
      stderr: Readable.from([]),
    });
    void Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')]).then(() =>
      child.emit('close', 0),
    );
    return child;
  }

  async function runMain(env: Record<string, string | undefined>) {
    jest.mocked(spawn).mockClear();
    const dir = mkdtempSync(join(tmpdir(), 'run-shards-visual-'));
    const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(dir);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(spawn).mockImplementation(fakeSpawn as never);
    try {
      const code = await main({ env, argv: ['node', 'run-shards.js'] });
      const tests = jest
        .mocked(spawn)
        .mock.calls.map((c) => c[1] as string[])
        .filter((a) => a[0] === 'test' && !a.includes('--list'));
      return { code, tests, errors: error.mock.calls.flat().join('\n') };
    } finally {
      jest.restoreAllMocks();
      cwdSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('exits 1 before spawning anything for an unknown value', async () => {
    const { code, errors } = await runMain({ E2E_VISUAL: 'sometimes' });
    expect(code).toBe(1);
    expect(errors).toMatch(/E2E_VISUAL/);
    expect(jest.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('only executes just the visual projects, skip just the shards', async () => {
    const only = (await runMain({ E2E_VISUAL: 'only' })).tests;
    expect(only).toHaveLength(1);
    expect(only[0]).toContain('--project=visual-mobile-dark');
    const skip = (await runMain({ E2E_VISUAL: 'skip', E2E_SHARDS: '2' })).tests;
    expect(skip).toHaveLength(2);
    expect(skip.flat()).not.toContain('--project=visual-mobile-dark');
  });
});
