import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  main,
  parseListTotal,
  parseShards,
  planShards,
  prepareMergeOutput,
  summarise,
} from './run-shards.js';

const cwd = '/work/web-app';
const argv = ['node', 'run-shards.js'];

function allRuns(options: Parameters<typeof planShards>[0]) {
  const plan = planShards({ cwd, ...options });
  return [...plan.behavioural, plan.visual].filter((r) => r !== null);
}

describe('planShards', () => {
  it('gives every shard its own ports, output dir and Vite cache (base+2i, base+2i+1)', () => {
    const { behavioural, visual } = planShards({ shards: 3, cwd });
    expect(behavioural.map((s) => s.env.E2E_MOCK_PORT)).toEqual(['4010', '4012', '4014']);
    expect(behavioural.map((s) => s.env.E2E_WEB_PORT)).toEqual(['4011', '4013', '4015']);
    expect(visual?.env).toMatchObject({ E2E_MOCK_PORT: '4016', E2E_WEB_PORT: '4017' });
    for (const key of ['E2E_OUTPUT_DIR', 'E2E_VITE_CACHE_DIR'] as const) {
      expect(new Set(behavioural.map((s) => s.env[key])).size).toBe(3);
    }
    expect(behavioural.map((s) => s.args.find((a) => a.startsWith('--shard=')))).toEqual([
      '--shard=1/3',
      '--shard=2/3',
      '--shard=3/3',
    ]);
    expect(behavioural.every((s) => s.args.includes('--project=chromium'))).toBe(true);
  });

  it.each([undefined, '4010', '4110', '5000'])('never overlaps ports (base %s)', (base) => {
    const runs = allRuns({ shards: 3, env: { E2E_PORT_BASE: base } });
    const mock = runs.map((r) => r.env.E2E_MOCK_PORT);
    const web = runs.map((r) => r.env.E2E_WEB_PORT);
    expect(new Set([...mock, ...web]).size).toBe(runs.length * 2);
    expect(runs).toHaveLength(4);
  });

  it('keeps two gate bases (4010 and 4110) disjoint', () => {
    const ports = (base: string) =>
      allRuns({ shards: 3, env: { E2E_PORT_BASE: base } }).flatMap((r) => [
        r.env.E2E_MOCK_PORT,
        r.env.E2E_WEB_PORT,
      ]);
    const a = new Set(ports('4010'));
    expect(ports('4110').some((p) => a.has(p))).toBe(false);
  });

  it('rejects an invalid or overflowing port base', () => {
    for (const bad of ['abc', '-1', '0', '1.5', '65535', '65531']) {
      expect(() => planShards({ shards: 2, cwd, env: { E2E_PORT_BASE: bad } })).toThrow(
        /E2E_PORT_BASE/,
      );
    }
    expect(() => planShards({ shards: 1, cwd, env: { E2E_PORT_BASE: '65530' } })).not.toThrow();
  });

  it('ignores the old E2E_MOCK_PORT/E2E_WEB_PORT variables', () => {
    const { behavioural } = planShards({
      shards: 1,
      cwd,
      env: { E2E_MOCK_PORT: '4710', E2E_WEB_PORT: '4873' },
    });
    expect(behavioural[0]?.env).toMatchObject({ E2E_MOCK_PORT: '4010', E2E_WEB_PORT: '4011' });
  });

  it('disables server reuse on every run', () => {
    for (const run of allRuns({ shards: 3 })) expect(run.env.E2E_REUSE_SERVER).toBe('0');
  });

  it('runs the four visual projects alone, never sharded, after the last shard', () => {
    const { visual } = planShards({ shards: 2, cwd });
    expect(visual?.args.filter((a) => a.startsWith('--project=visual-'))).toHaveLength(4);
    expect(visual?.args.some((a) => a.startsWith('--shard'))).toBe(false);
    expect(visual?.listArgs.some((a) => a.startsWith('--shard'))).toBe(false);
    expect(visual?.env).toMatchObject({ E2E_WORKERS: '1' });
  });

  it('defaults to 2 shards plus visual', () => {
    const plan = planShards({ cwd });
    expect(plan.behavioural).toHaveLength(2);
    expect(plan.visual).not.toBeNull();
  });

  it('lists each run without the blob reporter', () => {
    const [shard] = planShards({ shards: 2, cwd, args: ['--retries=0'] }).behavioural;
    expect(shard?.listArgs).toEqual(
      expect.arrayContaining(['--list', '--reporter=list', '--shard=1/2', '--retries=0']),
    );
    expect(shard?.listArgs.join(' ')).not.toContain('blob');
    expect(shard?.fullListArgs?.some((a) => a.startsWith('--shard'))).toBe(false);
  });

  it('passes extra args through and skips visual when only other specs are named', () => {
    const plan = planShards({ shards: 2, cwd, args: ['e2e/smoke.spec.ts'] });
    expect(plan.behavioural.every((s) => s.args.includes('e2e/smoke.spec.ts'))).toBe(true);
    expect(plan.visual).toBeNull();
    expect(plan.warnings.join('\n')).toMatch(/visual run skipped/);
    expect(planShards({ shards: 1, cwd, args: ['e2e/visual.spec.ts'] }).visual).not.toBeNull();
    expect(planShards({ shards: 1, cwd, args: ['--retries=0'] }).visual).not.toBeNull();
  });

  it('treats .spec.ts and slash args as filters but not option values', () => {
    expect(planShards({ shards: 1, cwd, args: ['foo.spec.ts'] }).hasFilters).toBe(true);
    expect(planShards({ shards: 1, cwd, args: ['e2e/dir'] }).hasFilters).toBe(true);
    for (const args of [
      ['--grep', 'foo'],
      ['-g', 'login'],
      ['--repeat-each', '2'],
    ]) {
      const plan = planShards({ shards: 1, cwd, args });
      expect(plan.hasFilters).toBe(false);
      expect(plan.visual).not.toBeNull();
      expect(plan.behavioural[0]?.args).toEqual(expect.arrayContaining(args));
    }
  });

  it('strips user --project args from every run and warns', () => {
    for (const args of [['--project=x'], ['--project', 'x'], ['-p', 'x']]) {
      const plan = planShards({ shards: 2, cwd, args });
      for (const run of [...plan.behavioural, plan.visual]) {
        expect(run?.args).not.toContain('x');
        expect(run?.args).not.toContain('--project=x');
        expect(run?.args).not.toContain('-p');
      }
      expect(plan.behavioural[0]?.args).toContain('--project=chromium');
      expect(plan.warnings.join('\n')).toMatch(/--project is owned/);
    }
  });

  it('writes every run blob report to its own folder (the reporter wipes its dir)', () => {
    const plan = planShards({ shards: 2, cwd });
    expect(plan.blobDir).toBe('/work/web-app/blob-report');
    const dirs = [...plan.behavioural, plan.visual].map((r) => r?.env.PLAYWRIGHT_BLOB_OUTPUT_DIR);
    expect(new Set(dirs).size).toBe(3);
    expect(dirs[0]).toBe('/work/web-app/blob-report/shard-1');
  });

  it('rejects a non-positive or fractional shard count', () => {
    expect(() => planShards({ shards: 0 })).toThrow(/E2E_SHARDS/);
    expect(() => planShards({ shards: 1.5 })).toThrow(/E2E_SHARDS/);
    expect(() => planShards({ shards: Number.NaN })).toThrow(/E2E_SHARDS/);
  });
});

describe('parseShards', () => {
  it('defaults when unset or empty', () => {
    expect(parseShards(undefined)).toBeUndefined();
    expect(parseShards('')).toBeUndefined();
  });

  it('accepts positive integers', () => {
    expect(parseShards('3')).toBe(3);
  });

  it.each(['abc', ' ', '-1', '0', '1e1', '1.5'])('rejects %j', (raw) => {
    expect(() => parseShards(raw)).toThrow(/E2E_SHARDS/);
  });
});

describe('main', () => {
  it.each([
    { E2E_SHARDS: 'abc' },
    { E2E_SHARDS: ' ' },
    { E2E_SHARDS: '0' },
    { E2E_SHARDS: '-1' },
    { E2E_SHARDS: '1e1' },
    { E2E_WORKERS: '2' },
    { E2E_PORT_BASE: 'nope' },
    { E2E_PORT_BASE: '70000' },
  ])('exits 1 before spawning anything for %j', async (env) => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(main({ env, argv })).resolves.toBe(1);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe('parseListTotal', () => {
  it('reads the Total line', () => {
    expect(parseListTotal('Listing tests:\n  a\nTotal: 42 tests in 7 files\n')).toBe(42);
    expect(parseListTotal('Total: 1 test in 1 file')).toBe(1);
    expect(parseListTotal('Total: 0 tests in 0 files')).toBe(0);
  });

  it('is 0 without a Total line', () => {
    expect(parseListTotal('')).toBe(0);
    expect(parseListTotal('Error: No tests found')).toBe(0);
  });
});

describe('summarise', () => {
  const ok = (name: string, expected: number, blobs = 1) => ({ name, code: 0, expected, blobs });

  it('is clean when everything matches; line order is passed, failed, skipped, flaky', () => {
    const { failures, line } = summarise(
      { expected: 8, unexpected: 0, skipped: 2, flaky: 1 },
      [ok('shard-1', 5), ok('shard-2', 6)],
      11,
      '2 shards',
    );
    expect(failures).toEqual([]);
    expect(line).toBe('E2E totals: 8 passed, 0 failed, 2 skipped, 1 flaky (2 shards)');
  });

  it('reports a non-zero run', () => {
    const { failures } = summarise({ expected: 3 }, [{ ...ok('shard-1', 3), code: 2 }], 3);
    expect(failures).toEqual(['shard-1 (exit 2)']);
  });

  it('reports a run with listed tests but no blob', () => {
    const { failures } = summarise({ expected: 3 }, [ok('shard-1', 3, 0)], 3);
    expect(failures).toEqual(['shard-1 (no blob report)']);
  });

  it('fails on zero total', () => {
    expect(summarise({}, [ok('shard-1', 0, 0)], 0).failures).toContain('zero tests ran');
  });

  it('never yields totals when stats are missing', () => {
    const { failures, line } = summarise(null, [ok('shard-1', 3)], 3);
    expect(failures).toContain('merged report missing');
    expect(line).toMatch(/^E2E totals: unavailable/);
    expect(line).not.toMatch(/passed/);
  });

  it('fails when merged total differs from listed', () => {
    expect(summarise({ expected: 4 }, [ok('shard-1', 5)], 5).failures).toEqual([
      'merged total 4 != listed 5',
    ]);
  });

  it('accepts an empty shard (listed 0, no blob) without changing totals', () => {
    const { failures, line } = summarise(
      { expected: 2 },
      [ok('shard-1', 1), ok('shard-2', 1), ok('shard-3', 0, 0)],
      2,
      '3 shards',
    );
    expect(failures).toEqual([]);
    expect(line).toContain('2 passed');
  });
});

describe('prepareMergeOutput', () => {
  it('deletes a stale merged JSON report and tolerates a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-shards-'));
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'merged-report.json');
      writeFileSync(file, '{"stats":{"expected":99}}');
      prepareMergeOutput(file);
      expect(existsSync(file)).toBe(false);
      expect(() => prepareMergeOutput(file)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
