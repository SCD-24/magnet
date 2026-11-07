import { describe, expect, it } from 'vitest';
import { baseRates } from './base-rates.js';
import type { BaseRate, OutcomeRecord } from './base-rates.js';
import { isSurprise } from './surprise.js';

const NOW = new Date('2026-11-07T00:00:00Z');
const shape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const at = new Date(NOW.getTime() - 86_400_000);

function history(ok: number, bad: number, callShape = shape): ReadonlyMap<string, BaseRate> {
  const rows: OutcomeRecord[] = [
    ...Array.from({ length: ok }, () => ({ callShape, status: 'ok' as const, occurredAt: at })),
    ...Array.from({ length: bad }, () => ({ callShape, status: 'error' as const, occurredAt: at })),
  ];
  return baseRates(rows, NOW);
}

const fail: OutcomeRecord = { callShape: shape, status: 'error', occurredAt: NOW };

describe('isSurprise', () => {
  it('cold start: no history is never a surprise', () => {
    expect(isSurprise(fail, new Map())).toBe(false);
    expect(isSurprise(fail, history(2, 0))).toBe(false);
  });

  it('a failure is a surprise at exactly 70% past success', () => {
    expect(isSurprise(fail, history(7, 3))).toBe(true);
  });

  it('a failure is not a surprise below 70% past success', () => {
    expect(isSurprise(fail, history(6, 4))).toBe(false);
  });

  it('a success is never a surprise', () => {
    expect(isSurprise({ ...fail, status: 'ok' }, history(10, 0))).toBe(false);
  });

  it('a Guard block counts as a failure', () => {
    expect(isSurprise({ ...fail, status: 'blocked' }, history(10, 0))).toBe(true);
  });

  it('falls back to the most detailed level with enough history', () => {
    const other = { ...shape, names: ['other'] };
    const h = history(10, 0, other);
    expect(isSurprise({ ...fail, callShape: other }, h)).toBe(true);
    // shape of `fail` has no shape-level history; subcommand level (shared via parents) is absent too.
    expect(isSurprise(fail, history(10, 0, { ...shape, program: 'npm' }))).toBe(true);
  });

  it('uses the detailed level even when a parent disagrees', () => {
    const flaky = { ...shape, subcommand: 'push' };
    const h = baseRates(
      [
        ...Array.from({ length: 3 }, () => ({
          callShape: flaky,
          status: 'error' as const,
          occurredAt: at,
        })),
        ...Array.from({ length: 12 }, () => ({
          callShape: shape,
          status: 'ok' as const,
          occurredAt: at,
        })),
      ],
      NOW,
    );
    expect(isSurprise({ ...fail, callShape: flaky }, h)).toBe(false);
  });
});
