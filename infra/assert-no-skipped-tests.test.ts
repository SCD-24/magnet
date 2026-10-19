import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  countStatuses,
  findNotPassed,
  parseCargoCounts,
  run,
  summarizeDir,
} from '../scripts/assert-no-skipped-tests.mjs';

const report = (...statuses: string[]): unknown => ({
  testResults: [
    {
      assertionResults: statuses.map((status, i) => ({
        status,
        fullName: `t${String(i)} ${status}`,
      })),
    },
  ],
});

const dirWith = (...reports: unknown[]): string => {
  const dir = mkdtempSync(join(tmpdir(), 'no-skip-'));
  mkdirSync(dir, { recursive: true });
  reports.forEach((r, i) => {
    writeFileSync(join(dir, `r${String(i)}.json`), JSON.stringify(r));
  });
  return dir;
};

describe('findNotPassed', () => {
  it('reports no offenders for an all-passed report', () => {
    expect(findNotPassed(report('passed', 'passed'))).toEqual({ total: 2, notPassed: [] });
  });

  it('lists skipped, todo and pending tests by fullName', () => {
    const result = findNotPassed(report('passed', 'skipped', 'todo', 'pending'));
    expect(result.notPassed).toEqual(['t1 skipped', 't2 todo', 't3 pending']);
  });
});

describe('run', () => {
  it('fails for an empty directory', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(run([dirWith()])).toBe(1);
  });

  it('fails when a test was skipped', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(run([dirWith(report('passed', 'skipped'))])).toBe(1);
  });

  it('passes when every test passed', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(run([dirWith(report('passed'), report('passed', 'passed'))])).toBe(0);
  });
});

describe('countStatuses', () => {
  it('counts passed, failed and every other status as skipped', () => {
    const counts = countStatuses(report('passed', 'failed', 'skipped', 'todo', 'pending'));
    expect(counts).toMatchObject({ passed: 1, failed: 1, skipped: 3 });
    expect(counts.notPassed).toHaveLength(4);
  });
});

describe('summarizeDir', () => {
  it('sums every report in the directory', () => {
    const sum = summarizeDir(dirWith(report('passed', 'skipped'), report('passed', 'failed')));
    expect(sum).toMatchObject({ reports: 2, total: 4, passed: 2, skipped: 1, failed: 1 });
    expect(sum.offenders).toHaveLength(2);
  });
});

describe('parseCargoCounts', () => {
  it('sums test result lines and counts ignored tests', () => {
    const out = [
      'running 3 tests',
      'test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.1s',
      'test result: FAILED. 4 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.2s',
    ].join('\n');
    expect(parseCargoCounts(out)).toEqual({ passed: 6, ignored: 1, failed: 1 });
  });

  it('returns zeros for output without results', () => {
    expect(parseCargoCounts('nothing')).toEqual({ passed: 0, ignored: 0, failed: 0 });
  });
});
