import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { RUNS_SQL } from './routine-runs.js';

/** Quoted dotted literals in a query: the event types it filters on. */
const quotedEventTypes = (sql: string): string[] =>
  [...sql.matchAll(/'([a-z_]+(?:\.[a-z_]+)+)'/g)].map((m) => m[1] ?? '');

describe('RUNS_SQL', () => {
  it('filters only on event types from EVENT_TYPES', () => {
    const known: readonly string[] = Object.values(EVENT_TYPES);
    const types = quotedEventTypes(RUNS_SQL);
    expect(new Set(types)).toEqual(
      new Set(['task.created', 'task.completed', 'task.failed', 'routine.run.skipped']),
    );
    for (const type of types) expect(known).toContain(type);
  });
});
