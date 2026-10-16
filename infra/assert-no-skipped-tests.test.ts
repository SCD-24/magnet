import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { findNotPassed, run } from '../scripts/assert-no-skipped-tests.mjs';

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
