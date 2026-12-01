import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { attachmentRefSchema } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import {
  createDelegatedTask,
  guardAgentWake,
  guardAgentWakeClosed,
  recordWakeHeld,
  wakeAgent,
} from './agent-wake.js';
import type { AgentWake, WakeProposal } from './agent-wake.js';
import type { ChannelTaskInput } from './delivery-types.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const logger = createLogger('test', 'silent');

const outcome = (o: Outcome, approvalId = ''): ActionOutcome =>
  ({ outcome: o, approvalId, reason: '', result: new Uint8Array() }) as ActionOutcome;

function fakeGuard(result: ActionOutcome | Error) {
  const proposals: MessageProposal[] = [];
  const guard: GuardClient = {
    proposeAction: (p) => {
      proposals.push(p);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
  return { guard, proposals };
}

const proposal = (taint: readonly string[]): WakeProposal => ({
  ...{ requestId: 'RQ', userId: USER, senderAgentId: SENDER, senderTaskId: 'T' },
  ...{ definitionVersion: '1', recipientId: RECIPIENT, taint, text: 'hello' },
});

function fakeDeps() {
  const tasks = new Set<string>();
  const dropped: Record<string, unknown>[] = [];
  const run = (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const key = `${String(params[5])}:${String(params[1])}`;
      if (tasks.has(key)) return Promise.resolve({ rows: [] });
      tasks.add(key);
      return Promise.resolve({ rows: [{ id: params[0] }] });
    }
    if (sql.startsWith('SELECT id, unattended FROM runtime.task')) {
      return Promise.resolve({ rows: [{ id: 'existing' }] });
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
    if (sql.includes('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      dropped.push(JSON.parse(params[4] as string) as Record<string, unknown>);
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const starts: ChannelTaskInput[] = [];
  const start = vi.fn((_n: string, o: { args: [ChannelTaskInput] }) => {
    starts.push(o.args[0]);
    return Promise.resolve({});
  });
  let n = 0;
  const deps = {
    pool,
    logger,
    agents: {
      getAgent: vi.fn().mockResolvedValue({ id: 'R', definitionVersion: '4' }),
      resolveHandle: vi.fn(),
      getDefaultAgent: vi.fn(),
    },
    temporal: { workflow: { start } },
    newId: () => `01ARZ3NDEKTSV4RRFFQ69G5FM${n++}`,
  } as RoutingDeps;
  return { deps, tasks, dropped, starts };
}

const wake = (taint: readonly string[]): AgentWake => ({
  ...{ via: 'mention', row: { id: EVENT, user_id: USER, payload: {} }, hop: 1 },
  ...{ senderAgentId: SENDER, recipientAgentId: RECIPIENT, correlationId: 'C', threadId: 'TH' },
  senderTaskId: 'T',
  ...{
    text: 'hi',
    taint,
    wakeCap: { limit: 5, dropped: {} as NonNullable<AgentWake['wakeCap']>['dropped'] },
  },
});

describe('wakeAgent run id', () => {
  /** Wakes with a spy on the task insert; `parentRun` is what the sender task's run lookup returns. */
  async function wakeWith(parentRun: unknown[]): Promise<unknown[]> {
    const calls: unknown[][] = [];
    const t = fakeDeps();
    const base = (t.deps.pool as unknown as { query: (s: string, p?: unknown[]) => unknown }).query;
    const spy = (sql: string, params: unknown[] = []): unknown => {
      if (sql.startsWith('SELECT run_id')) {
        expect(params).toEqual(['SENDER_TASK']);
        return Promise.resolve({ rows: parentRun });
      }
      if (sql.startsWith('INSERT INTO runtime.task')) calls.push(params);
      return base(sql, params);
    };
    const client = { query: spy, release: vi.fn() };
    const pool = { query: spy, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await wakeAgent({ ...t.deps, pool }, { ...wake([]), senderTaskId: 'SENDER_TASK' });
    expect(calls).toHaveLength(1);
    return calls[0] ?? [];
  }

  it('continues the sender task run, leaving hop and correlation id as given', async () => {
    const params = await wakeWith([{ run_id: 'RUN' }]);
    expect(params.slice(7, 9)).toEqual([1, 'C']);
    expect(params[11]).toBe('RUN');
  });

  it('stays null when the sender task has no run (created before run ids)', async () => {
    expect((await wakeWith([{ run_id: null }]))[11]).toBeNull();
    expect((await wakeWith([]))[11]).toBeNull();
  });
});

describe('wakeAgent unattended', () => {
  /** The task insert (sql and params) a wake makes. */
  async function insertOf(w: AgentWake): Promise<{ sql: string; params: unknown[] }> {
    const t = fakeDeps();
    const seen: { sql: string; params: unknown[] }[] = [];
    const base = (t.deps.pool as unknown as { query: (s: string, p?: unknown[]) => unknown }).query;
    const spy = (sql: string, params: unknown[] = []): unknown => {
      if (sql.startsWith('INSERT INTO runtime.task')) seen.push({ sql, params });
      return base(sql, params);
    };
    const client = { query: spy, release: vi.fn() };
    const pool = { query: spy, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await wakeAgent({ ...t.deps, pool }, w);
    return seen[0] ?? { sql: '', params: [] };
  }

  it('stores the task as inheriting the unattended state of the sender task (#986)', async () => {
    const { sql, params } = await insertOf({ ...wake([]), senderTaskId: 'SENDER_TASK' });
    expect(sql).toContain('p.unattended OR p.routine_id IS NOT NULL');
    expect(sql).toContain('p.id = $13::public.ulid');
    expect(params[12]).toBe('SENDER_TASK');
  });

  it('stores the routine its sender task runs for or descends from as the origin (#860 M1)', async () => {
    const { sql } = await insertOf({ ...wake([]), senderTaskId: 'SENDER_TASK' });
    expect(sql).toContain('origin_routine_id');
    expect(sql).toContain('COALESCE(p.routine_id, p.origin_routine_id)');
    expect(sql).toContain('p.id = $13::public.ulid');
  });

  it('stores the task as unattended when the sender task row is missing (#986)', async () => {
    const { sql } = await insertOf({ ...wake([]), senderTaskId: 'GONE' });
    // Fail closed: no sender row to inherit from must not make an attended task.
    expect(sql).toContain('p.id = $13::public.ulid), true)');
    expect(sql).not.toContain('), false)');
  });

  /** The workflow inputs a wake starts when the task insert reports `unattended` (or a repeat finds it stored). */
  async function startedWith(stored: boolean, repeat: boolean): Promise<ChannelTaskInput[]> {
    const t = fakeDeps();
    const base = (t.deps.pool as unknown as { query: (s: string, p?: unknown[]) => unknown }).query;
    const spy = (sql: string, params: unknown[] = []): unknown => {
      if (sql.startsWith('INSERT INTO runtime.task')) {
        const rows = repeat ? [] : [{ id: params[0], unattended: stored }];
        return Promise.resolve({ rows });
      }
      if (sql.startsWith('SELECT id, unattended FROM runtime.task')) {
        return Promise.resolve({ rows: [{ id: 'existing', unattended: stored }] });
      }
      return base(sql, params);
    };
    const client = { query: spy, release: vi.fn() };
    const pool = { query: spy, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await wakeAgent({ ...t.deps, pool }, wake([]));
    return t.starts;
  }

  it('starts the workflow unattended when the stored task inherited it from the sender (#986)', async () => {
    const [input] = await startedWith(true, false);
    expect(input?.unattended).toBe(true);
  });

  it('starts a repeated wake unattended from the stored task state (#986)', async () => {
    const [input] = await startedWith(true, true);
    expect(input?.unattended).toBe(true);
  });

  it('leaves the workflow input attended when the stored task is attended', async () => {
    expect((await startedWith(false, false))[0]?.unattended).toBeUndefined();
    expect((await startedWith(false, true))[0]?.unattended).toBeUndefined();
  });
});

describe('createDelegatedTask run id', () => {
  it('copies the run of the parent task, correlation id untouched', async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    const c = {
      query: (sql: string, params: unknown[] = []) => {
        if (sql.startsWith('INSERT INTO runtime.task')) seen.push({ sql, params });
        const isRunLookup = sql.startsWith('SELECT run_id');
        return Promise.resolve({ rows: [isRunLookup ? { run_id: 'RUN' } : { id: 'CHILD' }] });
      },
    } as unknown as pg.PoolClient;
    const d = {
      ...{ row: { id: EVENT, user_id: USER, payload: {} }, senderAgentId: SENDER },
      ...{ recipientAgentId: RECIPIENT, parentTaskId: 'PARENT', delegationDepth: 1, hop: 2 },
      ...{ correlationId: 'C', threadId: 'TH', definitionVersion: 3 },
    };
    await createDelegatedTask(c, { newId: () => 'ID' }, d);
    const insert = seen[0];
    expect(insert?.params.slice(8, 11)).toEqual([2, 'C', 3]);
    expect(insert?.params.slice(11)).toEqual(['PARENT', [], 'RUN']);
  });
});

describe('guardAgentWake', () => {
  it('proposes a MESSAGE to agent:<id> carrying the taint and allows on ALLOW', async () => {
    const g = fakeGuard(outcome(Outcome.ALLOW));
    expect(await guardAgentWake(g.guard, proposal(['web']))).toEqual({ allowed: true });
    expect(g.proposals[0]).toMatchObject({ destination: `agent:${RECIPIENT}`, taint: ['web'] });
  });

  it('holds an ASK that names an approval as taint_held, tainted or not (a rule ASK resumes too)', async () => {
    const g = fakeGuard(outcome(Outcome.ASK, 'ap'));
    for (const taint of [['web'], []]) {
      expect(await guardAgentWake(g.guard, proposal(taint))).toMatchObject({
        ...{ allowed: false, reason: 'taint_held' },
      });
    }
  });

  it('holds an ASK with no approval as guard_denied: nothing could resume it, tainted or not', async () => {
    const g = fakeGuard(outcome(Outcome.ASK));
    for (const taint of [['web'], []]) {
      expect(await guardAgentWake(g.guard, proposal(taint))).toMatchObject({
        ...{ allowed: false, reason: 'guard_denied' },
      });
    }
  });

  it('holds BLOCK as guard_denied', async () => {
    const g = fakeGuard(outcome(Outcome.BLOCK));
    expect(await guardAgentWake(g.guard, proposal(['web']))).toMatchObject({
      ...{ allowed: false, reason: 'guard_denied' },
    });
  });
});

describe('guardAgentWakeClosed', () => {
  it('throws when the guard is unreachable, so the caller retries instead of holding', async () => {
    const g = fakeGuard(new Error('down'));
    await expect(guardAgentWakeClosed(g.guard, proposal(['web']), logger)).rejects.toThrow('down');
  });

  it('holds ASK and BLOCK, allows ALLOW', async () => {
    const ask = fakeGuard(outcome(Outcome.ASK, 'a'));
    const block = fakeGuard(outcome(Outcome.BLOCK));
    const ok = fakeGuard(outcome(Outcome.ALLOW));
    expect(await guardAgentWakeClosed(ask.guard, proposal(['web']), logger)).toMatchObject({
      reason: 'taint_held',
    });
    expect(await guardAgentWakeClosed(block.guard, proposal([]), logger)).toMatchObject({
      allowed: false,
    });
    expect(await guardAgentWakeClosed(ok.guard, proposal(['web']), logger)).toEqual({
      allowed: true,
    });
  });

  it('a transient failure (Unavailable, a code-less connection error) still throws', async () => {
    for (const error of [new ConnectError('down', Code.Unavailable), new Error('ECONNRESET')]) {
      const g = fakeGuard(error);
      await expect(guardAgentWakeClosed(g.guard, proposal(['web']), logger)).rejects.toBe(error);
    }
  });

  it('a permanent failure is logged and answered guard_denied, not thrown', async () => {
    const error = vi.fn();
    const spy = { ...logger, error } as unknown as typeof logger;
    const g = fakeGuard(new ConnectError('bad args', Code.InvalidArgument));
    expect(await guardAgentWakeClosed(g.guard, proposal(['web']), spy)).toEqual({
      ...{ allowed: false, reason: 'guard_denied', outcome: undefined },
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        ...{ event: 'agent_wake.guard_permanent_error', code: 'InvalidArgument' },
        ...{ err: 'bad args', recipientAgentId: RECIPIENT },
      }),
      'guard',
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('hello');
  });

  it('without a guard holds a tainted wake and allows an untainted one', async () => {
    expect(await guardAgentWakeClosed(undefined, proposal(['web']), logger)).toEqual({
      ...{ allowed: false, reason: 'guard_denied', outcome: undefined },
    });
    expect(await guardAgentWakeClosed(undefined, proposal([]), logger)).toEqual({ allowed: true });
  });
});

describe('wakeAgent', () => {
  it('creates the task once per (event, recipient), with taint on the workflow input', async () => {
    const f = fakeDeps();
    await wakeAgent(f.deps, wake(['web']));
    await wakeAgent(f.deps, wake(['web']));
    expect(f.tasks.size).toBe(1);
    expect(f.starts[0]).toMatchObject({ ownerAgentId: RECIPIENT, taint: ['web'] });
  });

  it('omits the taint key for an untainted wake', async () => {
    const f = fakeDeps();
    await wakeAgent(f.deps, wake([]));
    expect(f.starts[0]).not.toHaveProperty('taint');
  });
});

describe('wakeAgent origin', () => {
  it('keeps taint and origin together on the woken task input (ALLOW lifts the hold, not the taint)', async () => {
    const f = fakeDeps();
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    await wakeAgent(f.deps, { ...wake(['web']), origin });
    expect(f.starts[0]).toMatchObject({ ownerAgentId: RECIPIENT, taint: ['web'], origin });
  });
});

describe('wakeAgent attachments', () => {
  const ref = attachmentRefSchema.parse({
    path: 'uploads/a.png',
    version: 1,
    sha256: 'd'.repeat(64),
    name: 'a.png',
    mediaType: 'image/png',
    size: 5,
  });

  it('carries the chain references on the input, while the goal and framed text stay file-free', async () => {
    const f = fakeDeps();
    await wakeAgent(f.deps, { ...wake([]), attachments: [ref] });
    expect(f.starts[0]?.attachments).toEqual([ref]);
    expect(f.starts[0]).not.toHaveProperty('taint');
    expect(JSON.stringify(f.starts[0]?.userText)).not.toContain('a.png');
  });

  it('omits the attachments key for a wake without references', async () => {
    const f = fakeDeps();
    await wakeAgent(f.deps, { ...wake([]), attachments: [] });
    await wakeAgent(f.deps, wake([]));
    expect(f.starts[0]).not.toHaveProperty('attachments');
  });
});

describe('recordWakeHeld', () => {
  it('records an agent.message.dropped event with the reason', async () => {
    const f = fakeDeps();
    await recordWakeHeld(f.deps, {
      ...{ reason: 'taint_held', stage: 'delivery', userId: USER, messageId: EVENT },
      ...{ senderAgentId: SENDER, recipientAgentId: RECIPIENT, senderTaskId: EVENT },
      ...{ correlationId: EVENT, threadId: EVENT, hop: 1, limit: 0 },
    });
    expect(f.dropped[0]).toMatchObject({ reason: 'taint_held' });
  });
});
