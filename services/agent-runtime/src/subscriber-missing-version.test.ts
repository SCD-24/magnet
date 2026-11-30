import { createLogger } from '@magnet/service-kit';
import { fakePool } from '@magnet/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { SELECT_ACTIVE_PAUSE } from './room-pause-state.js';
import { createSubscriber } from './subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const BAD_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const GOOD_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const BAD_EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const GOOD_EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const SAVE_CURSOR_SQL = 'INSERT INTO runtime.subscription_cursor';

function setup(maxAttempts: number) {
  const rows = [
    {
      id: BAD_EVENT,
      user_id: USER,
      payload: { threadId: THREAD, text: 'a', targetAgentId: BAD_AGENT },
    },
    {
      id: GOOD_EVENT,
      user_id: USER,
      payload: { threadId: THREAD, text: 'b', targetAgentId: GOOD_AGENT },
    },
  ];
  let cursor: unknown;
  const { pool, calls } = fakePool({
    handler: (text, params) => {
      if (text === SELECT_ACTIVE_PAUSE) return [];
      if (text.includes('FROM event_log.event')) return rows;
      if (text.startsWith('INSERT INTO runtime.task')) return [{ id: TASK }];
      if (text.startsWith(SAVE_CURSOR_SQL)) cursor = params[1];
      if (text.includes('FROM runtime.subscription_cursor') && cursor !== undefined) {
        return [{ last_event_id: cursor }];
      }
      return [];
    },
  });
  const start = vi.fn().mockResolvedValue({});
  const alerts = { record: vi.fn() };
  const agents = {
    getAgent: vi.fn(({ agentId }: { agentId: string }) =>
      Promise.resolve({
        id: agentId,
        ...(agentId === GOOD_AGENT ? { definitionVersion: '3' } : {}),
      }),
    ),
    resolveHandle: vi.fn(),
    getDefaultAgent: vi.fn(),
  };
  const sub = createSubscriber({
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents,
    temporal: { workflow: { start } },
    logger: createLogger('test', 'silent'),
    newId: () => TASK,
    alerts,
    wakeRetry: { maxAttempts, maxAgeMs: 3_600_000 },
  } as unknown as Parameters<typeof createSubscriber>[0]);
  const cursorSaves = () =>
    calls.filter((c) => c.sql.startsWith(SAVE_CURSOR_SQL)).map((c) => c.params?.[1]);
  const taskInserts = () => calls.filter((c) => c.sql.startsWith('INSERT INTO runtime.task'));
  return { sub, start, alerts, cursorSaves, taskInserts };
}

describe('subscriber: an agent with no active definition version (#678)', () => {
  it('retries below the cap: no task, no alert, the cursor stays before the event', async () => {
    const t = setup(3);
    await t.sub.drain();
    expect(t.taskInserts()).toHaveLength(0);
    expect(t.start).not.toHaveBeenCalled();
    expect(t.alerts.record).not.toHaveBeenCalled();
    expect(t.cursorSaves()).not.toContain(BAD_EVENT);
  });

  it('gives up at the cap with an alert, then still handles the later event', async () => {
    const t = setup(2);
    // drain() reports failures through its retry timer, not a rejection: pass until the cap.
    await t.sub.drain();
    await t.sub.drain();
    expect(t.alerts.record).toHaveBeenCalledTimes(1);
    expect(t.alerts.record).toHaveBeenCalledWith(
      'agent_wake.event_abandoned',
      expect.objectContaining({
        ...{ eventId: BAD_EVENT, code: 'missing_active_version', userId: USER },
        ...{ threadId: THREAD, agentId: BAD_AGENT },
      }),
    );
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.taskInserts()).toHaveLength(1);
    expect(t.taskInserts()[0]?.params?.[1]).toBe(GOOD_AGENT);
    expect(t.cursorSaves().at(-1)).toBe(GOOD_EVENT);
    await t.sub.stop();
  });
});
