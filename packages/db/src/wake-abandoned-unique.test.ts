import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const FILE = '0224_wake_abandoned_unique.sql';

describe('0224_wake_abandoned_unique (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');

  it('creates the partial unique index with the same key in the cleanup and the index', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS agent_wake_abandoned_uq');
    expect(sql).toContain("WHERE type = 'agent_wake.event_abandoned';");
    const parts = [
      "payload->>'eventId'",
      "payload->>'subscriber'",
      'user_id',
      "coalesce(agent_id::text, '')",
    ];
    const partition = sql.slice(sql.indexOf('PARTITION BY'), sql.indexOf('ORDER BY occurred_at'));
    const indexAt = sql.indexOf('CREATE UNIQUE INDEX');
    const index = sql.slice(indexAt, sql.indexOf('WHERE type', indexAt));
    for (const text of [partition, index]) {
      const at = parts.map((p) => text.indexOf(p));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
  });

  it('lifts the delete trigger and FORCE RLS only around the DELETE', () => {
    const del = sql.indexOf('DELETE FROM event_log.event');
    expect(sql.indexOf('DISABLE TRIGGER event_no_update_delete')).toBeLessThan(del);
    expect(sql.indexOf('ENABLE TRIGGER event_no_update_delete')).toBeGreaterThan(del);
    expect(sql.indexOf('NO FORCE ROW LEVEL SECURITY')).toBeLessThan(del);
    const force = sql.indexOf('ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY');
    expect(force).toBeGreaterThan(del);
    expect(sql.indexOf('CREATE UNIQUE INDEX')).toBeGreaterThan(force);
  });
});
