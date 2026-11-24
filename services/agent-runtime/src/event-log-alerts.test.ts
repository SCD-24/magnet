import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { eventLogAlerts } from './event-log-alerts.js';
import { EVENT_ABANDONED_ALERT, GUARD_UNAUTHENTICATED_ALERT } from './guard-error.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

function harness(insertFails = false) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: vi.fn((sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const insert = sql.startsWith('INSERT INTO event_log.event');
      return insert && insertFails
        ? Promise.reject(new Error('rls secret text'))
        : Promise.resolve({ rows: [] });
    }),
    release: vi.fn(),
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const alerts = eventLogAlerts(pool, logger as never, () => 'EVID');
  const inserts = () => queries.filter((q) => q.sql.startsWith('INSERT INTO event_log.event'));
  const flush = () => new Promise((r) => setImmediate(r));
  const queriesOf = () => queries;
  return { alerts, logger, inserts, flush, queries: queriesOf };
}

const FIELDS = {
  ...{ subscriber: 'room-reply', code: 'Unavailable', eventId: EVENT },
  ...{ attempts: 3, ageMs: 42, userId: USER, extra: 'must not be stored' },
};

describe('eventLogAlerts', () => {
  it('records one text-free system event row in the tenant and still logs the alert', async () => {
    const h = harness();
    h.alerts.record(EVENT_ABANDONED_ALERT, FIELDS);
    await h.flush();
    const rows = h.inserts();
    expect(rows).toHaveLength(1);
    const [id, type, payload, user, source, trust] = rows[0]?.params ?? [];
    expect([id, type, user, source, trust]).toEqual([
      ...['EVID', EVENT_TYPES.agentWakeEventAbandoned, USER],
      ...['agent-runtime', 'system'],
    ]);
    expect(JSON.parse(payload as string)).toEqual({
      ...{ subscriber: 'room-reply', code: 'Unavailable', eventId: EVENT },
      ...{ attempts: 3, ageMs: 42 },
    });
    const logged = h.logger.error.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(logged).toMatchObject({ event: EVENT_ABANDONED_ALERT, alert: true, attempts: 3 });
    expect(logged).not.toHaveProperty('userId');
  });

  it('inserts with ON CONFLICT DO NOTHING on the agent_wake_abandoned_uq key, not NOT EXISTS', async () => {
    const h = harness();
    h.alerts.record(EVENT_ABANDONED_ALERT, FIELDS);
    await h.flush();
    const sql = h.inserts()[0]?.sql ?? '';
    expect(sql).toContain("ON CONFLICT ((payload->>'eventId'), (payload->>'subscriber'), user_id,");
    expect(sql).toContain("(coalesce(agent_id::text, ''))");
    expect(sql).toContain("WHERE type = 'agent_wake.event_abandoned'");
    expect(sql).toContain('DO NOTHING');
    expect(sql).not.toContain('NOT EXISTS');
  });

  it('only logs other alerts', async () => {
    const h = harness();
    h.alerts.record(GUARD_UNAUTHENTICATED_ALERT, { ...FIELDS, code: 'Unauthenticated' });
    await h.flush();
    expect(h.inserts()).toHaveLength(0);
    expect(h.logger.error).toHaveBeenCalledTimes(1);
  });

  it('swallows an insert failure and logs agent_wake.alert_record_failed with ids only', async () => {
    const h = harness(true);
    expect(() => h.alerts.record(EVENT_ABANDONED_ALERT, FIELDS)).not.toThrow();
    await h.flush();
    const failed = h.logger.error.mock.calls.find(
      (c) => (c[0] as { event?: string }).event === 'agent_wake.alert_record_failed',
    );
    expect(failed?.[0]).toEqual({
      ...{ event: 'agent_wake.alert_record_failed', eventId: EVENT, userId: USER },
    });
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain('secret text');
  });

  const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
  const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
  const NO_VERSION = {
    ...FIELDS,
    ...{ subscriber: 'message', code: 'missing_active_version', threadId: THREAD, agentId: AGENT },
  };

  it('stores threadId and agentId of a missing-version abandon, and the agent as agent_id', async () => {
    const h = harness();
    h.alerts.record(EVENT_ABANDONED_ALERT, NO_VERSION);
    await h.flush();
    const [row] = h.inserts();
    expect(JSON.parse(row?.params[2] as string)).toEqual({
      ...{ subscriber: 'message', code: 'missing_active_version', eventId: EVENT },
      ...{ attempts: 3, ageMs: 42, threadId: THREAD, agentId: AGENT },
    });
    expect(row?.params[6]).toBe(AGENT);
  });

  it('leaves threadId, agentId and agent_id out when the alert has none', async () => {
    const h = harness();
    h.alerts.record(EVENT_ABANDONED_ALERT, FIELDS);
    await h.flush();
    const [row] = h.inserts();
    expect(JSON.parse(row?.params[2] as string)).not.toHaveProperty('threadId');
    expect(JSON.parse(row?.params[2] as string)).not.toHaveProperty('agentId');
    expect(row?.params[6]).toBeNull();
  });
});
