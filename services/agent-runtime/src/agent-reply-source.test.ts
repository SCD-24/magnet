import { EVENT_TYPES, WAKE_FIRED_EVENT } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { MAX_WAKE_CHAIN, returnSourceOf } from './agent-reply-source.js';

/**
 * The wake walk's guards that a fake pool can pin: the chain limit and the owner and tenant
 * bindings of every step's SQL. Under row-level security the tenant binding is a second line of
 * defence that a database test cannot see fail, so it is pinned by what the query is sent.
 */
const USER = ulid();
const AGENT = ulid();
const START = ulid();
const PARENTS = Array.from({ length: MAX_WAKE_CHAIN + 2 }, () => ulid());

interface Call {
  sql: string;
  params: unknown[];
}

const wake = (taskId: string) => ({
  ...{ wakeId: ulid(), vmId: ulid(), agentId: AGENT, taskId },
  ...{ kind: 'program', reason: 'condition', firedAt: 1, note: 'n' },
});

const message = () => ({
  ...{ messageId: ulid(), userId: USER, senderAgentId: ulid(), recipientAgentId: AGENT },
  ...{ threadId: ulid(), correlationId: ulid(), idempotencyKey: 'k', hop: 1 },
  ...{ senderTaskId: ulid(), priority: 'normal', kind: 'message' },
});

/**
 * A pool for a chain of `wakes` wake tasks above the answering one: every task is a wake of AGENT
 * continuing the next, and the task after the last wake was started by an agent message.
 */
function chainPool(wakes: number, calls: Call[]): pg.Pool {
  const query = (sql: string, params: unknown[] = []) => {
    if (!sql.includes('JOIN event_log.event')) return Promise.resolve({ rows: [] });
    const at = calls.length;
    calls.push({ sql, params });
    const row = { definition_version: null, event_id: ulid() };
    const next = PARENTS[at] as string;
    const step =
      at < wakes
        ? { type: WAKE_FIRED_EVENT, payload: wake(next), parent_task_id: next }
        : { type: EVENT_TYPES.agentMessage, payload: message(), parent_task_id: null };
    return Promise.resolve({ rows: [{ ...row, ...step }] });
  };
  const client = { query, release: () => undefined };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
}

const walk = (wakes: number, calls: Call[] = []) =>
  returnSourceOf(
    { pool: chainPool(wakes, calls) },
    { id: ulid(), user_id: USER, payload: {} },
    { taskId: START, agentId: AGENT },
  );

describe('return source of a wake continuation (walk limits)', () => {
  it('follows exactly 5 wake tasks up and no further', async () => {
    expect(MAX_WAKE_CHAIN).toBe(5);
    expect(await walk(MAX_WAKE_CHAIN)).toMatchObject({ continuation: true });
    expect(await walk(MAX_WAKE_CHAIN + 1)).toBeUndefined();
  });

  it('binds the owner agent and the tenant at every step of the walk', async () => {
    const calls: Call[] = [];
    await walk(MAX_WAKE_CHAIN, calls);
    expect(calls.length).toBeGreaterThan(MAX_WAKE_CHAIN);
    for (const { sql, params } of calls) {
      expect(sql).toContain('t.owner_agent_id = $2');
      expect(sql).toContain('t.user_id = $3');
      expect(params.slice(1)).toEqual([AGENT, USER]);
    }
    expect(calls.map((c) => c.params[0])).toEqual([START, ...PARENTS.slice(0, MAX_WAKE_CHAIN)]);
  });

  it('accepts an agent message only as untrusted and a wake firing only as system', async () => {
    const calls: Call[] = [];
    await walk(1, calls);
    for (const { sql } of calls) {
      expect(sql).toContain(`e.type = '${EVENT_TYPES.agentMessage}' AND e.trust = 'untrusted'`);
      expect(sql).toContain(`e.type = '${WAKE_FIRED_EVENT}' AND e.trust = 'system'`);
    }
  });
});
