import { describe, expect, it, vi } from 'vitest';
import { createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { createContextHandlers } from './context.js';
import type { ContextDeps } from './context.js';

const ID = (n: number): string => '0' + String(n).repeat(25);
const req = { userId: ID(1), agentId: ID(2), threadId: ID(3), maxTurns: 0, query: '' };
const ctx = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-runtime')),
} as HandlerContext;
const ROW = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FB1',
  text: 'Use Postgres.',
  taint: ['web'],
  source: 'agent',
  created_at: new Date('2026-01-01T00:00:00Z'),
};

function poolWith(decisions: () => Promise<{ rows: unknown[] }>) {
  const sql: string[] = [];
  const query = vi.fn((text: string, params?: unknown[]) => {
    sql.push(text);
    if (!text.includes('FROM runtime.decision_record')) return Promise.resolve({ rows: [] });
    expect(params).toEqual([req.threadId, req.agentId]);
    return decisions();
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: () => {} }),
  } as unknown as pg.Pool;
  return { pool, sql };
}

const depsWith = (warn: ReturnType<typeof vi.fn>): ContextDeps =>
  ({ retrieval: { enabled: false }, logger: { warn } }) as unknown as ContextDeps;

describe('BuildContext decision records', () => {
  it('maps the rows to decisions with their labels and an ISO time', async () => {
    const { pool } = poolWith(() => Promise.resolve({ rows: [ROW] }));
    const res = await createContextHandlers(pool).buildContext(req, ctx);
    expect(res.decisions).toEqual([
      {
        id: ROW.id,
        text: ROW.text,
        createdAt: '2026-01-01T00:00:00.000Z',
        taint: ['web'],
        source: 'agent',
      },
    ]);
  });

  it('reads the records of the agent and the user in the thread, at most 50, oldest first', async () => {
    const { pool, sql } = poolWith(() => Promise.resolve({ rows: [] }));
    await createContextHandlers(pool).buildContext(req, ctx);
    const read = sql.find((t) => t.includes('FROM runtime.decision_record')) ?? '';
    expect(read).toContain("user_id = current_setting('app.user_id', true)");
    expect(read).toContain("(agent_id = $2 OR (agent_id IS NULL AND source = 'user'))");
    expect(read).toContain('ORDER BY created_at, id LIMIT 50');
  });

  it('sends no records and warns with the event only, when the read fails', async () => {
    const warn = vi.fn();
    const failing = () => Promise.reject(new Error('permission denied: Use Postgres.'));
    const { pool, sql } = poolWith(failing);
    const res = await createContextHandlers(pool, depsWith(warn)).buildContext(req, ctx);
    expect(res).toMatchObject({ turns: [], decisions: [] });
    expect(sql).toContain('ROLLBACK TO SAVEPOINT context_decisions');
    expect(warn).toHaveBeenCalledOnce();
    const [meta] = warn.mock.calls[0] as [{ event: string }];
    expect(meta.event).toBe('memory.context.decisions_failed');
  });
});
