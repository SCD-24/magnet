import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const PAUSE_FILE = '0055_agent_message_pause_unique.sql';

describe('0055_agent_message_pause_unique (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, PAUSE_FILE), 'utf8');

  it('creates the partial unique index and restores the trigger and FORCE RLS', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS agent_message_pause_uq');
    expect(sql).toContain("payload->>'reason' IN ('hop_limit', 'wake_limit')");
    // The key is the same five parts, in order, in the duplicate cleanup and in the index.
    const parts = [
      "coalesce(payload->>'threadId', '')",
      "payload->>'correlationId'",
      "payload->>'reason'",
      "coalesce(payload->>'messageId', '')",
      "coalesce(payload->>'recipientAgentId', '')",
    ];
    const partition = sql.slice(sql.indexOf('PARTITION BY'), sql.indexOf('ORDER BY occurred_at'));
    const indexAt = sql.indexOf('CREATE UNIQUE INDEX');
    const index = sql.slice(indexAt, sql.indexOf('WHERE type', indexAt));
    for (const text of [partition, index]) {
      const at = parts.map((p) => text.indexOf(p));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
    const del = sql.indexOf('DELETE FROM event_log.event');
    expect(sql.indexOf('DISABLE TRIGGER event_no_update_delete')).toBeLessThan(del);
    expect(sql.indexOf('ENABLE TRIGGER event_no_update_delete')).toBeGreaterThan(del);
    expect(sql.indexOf('NO FORCE ROW LEVEL SECURITY')).toBeLessThan(del);
    const force = sql.indexOf('ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY');
    expect(force).toBeGreaterThan(del);
  });
});
