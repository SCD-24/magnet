import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { DescribedTool, RuntimeActivityDeps, ToolRef } from './activities.js';
import { allInOrder } from './build-context.js';
import { stopNote } from './cancelled-context.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const MATE = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';

/** SQL fragments of the reads (room-routing, room-delegation, room-context, context-rooms). */
const ROOM_SQL = 'FROM runtime.room WHERE';
const MEMBERS_SQL = 'FROM runtime.room_member WHERE room_id';
const TASK_ROOM_SQL = "e.type = 'task.created'";
const REPLIES_SQL = "type = 'agent.reply'";

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A pg pool whose every query yields one macrotask, so transactions started together overlap;
 * `peak` is the most clients checked out at once, `sql` every statement in issue order.
 */
function countingPool(
  rowsFor: (sql: string, params?: unknown[]) => unknown[] | Error = () => [],
  onQuery: (sql: string) => void = () => undefined,
) {
  const state = { open: 0, peak: 0, sql: [] as string[] };
  const query = async (sql: string, params?: unknown[]) => {
    state.sql.push(sql);
    onQuery(sql);
    await nextTurn();
    const rows = rowsFor(sql, params);
    if (rows instanceof Error) throw rows;
    return { rows, rowCount: rows.length };
  };
  const connect = () => {
    state.open += 1;
    state.peak = Math.max(state.peak, state.open);
    return Promise.resolve({ query, release: () => void (state.open -= 1) });
  };
  return { pool: { connect } as unknown as pg.Pool, state };
}

/** A room thread with this agent as lead and one other member. */
const roomRows = (sql: string): unknown[] => {
  if (sql.includes(ROOM_SQL)) return [{ lead_agent_id: AGENT, archived_at: null }];
  if (sql.includes(MEMBERS_SQL))
    return [AGENT, MATE].map((agent_id) => ({ agent_id, wake: 'all' }));
  return [];
};

const tool = (toolId: string, action: string, toolRef: string): DescribedTool => ({
  ...{ modelName: `${toolId}_${action}`, toolId, version: 1, action, toolRef },
  ...{ description: action, inputSchemaJson: '{"type":"object"}', destination: '' },
  credentialHandle: '',
});
const ref = (toolId: string, action: string): ToolRef => ({
  toolId,
  version: 1,
  actions: [action],
});

function baseDeps(pool: pg.Pool, refs: ToolRef[] = []): RuntimeActivityDeps {
  return {
    pool,
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: {
      getAgent: vi.fn((r: { agentId: string }) =>
        Promise.resolve({
          instructions: 'i',
          modelClass: 'triage',
          handle: `@${r.agentId}`,
          tools: refs,
        }),
      ),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    },
    guard: {} as unknown as NonNullable<RuntimeActivityDeps['guard']>,
    tools: { describeTools: vi.fn().mockResolvedValue({ tools: [] }) },
  };
}

describe('allInOrder', () => {
  /** Whether `promise` has settled after one macrotask. */
  const settledYet = async (promise: Promise<unknown>) => {
    let settled = false;
    promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    await nextTurn();
    return settled;
  };

  it('waits for an earlier pending promise when a later one fails first', async () => {
    const first = deferred<number>();
    const second = deferred<number>();
    const run = allInOrder([first.promise, second.promise]);
    second.reject(new Error('second'));
    expect(await settledYet(run)).toBe(false);
    first.reject(new Error('first'));
    await expect(run).rejects.toThrow('first');
  });

  it('throws as soon as the earliest failure is decided, with a later one still pending', async () => {
    const later = deferred<number>();
    const run = allInOrder([
      Promise.resolve(1),
      Promise.reject(new Error('second')),
      later.promise,
    ]);
    expect(await settledYet(run)).toBe(true);
    await expect(run).rejects.toThrow('second');
  });

  it('handles a later failure that comes after the throw', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const later = deferred<number>();
      const run = allInOrder([Promise.reject(new Error('first')), later.promise]);
      await expect(run).rejects.toThrow('first');
      later.reject(new Error('later'));
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('returns every value in order', async () => {
    await expect(allInOrder([Promise.resolve(1), Promise.resolve('a')])).resolves.toEqual([1, 'a']);
  });
});

describe('buildContext read order', () => {
  it('starts the thread, agent, roster and delegation-place reads before any of them ends', async () => {
    const { pool, state } = countingPool();
    const deps = baseDeps(pool, [ref('T1', 'send')]);
    const gate = deferred<void>();
    const started = { memory: deferred<void>(), agent: deferred<void>(), roster: deferred<void>() };
    const held = <T>(signal: { resolve: () => void }, value: T) =>
      vi.fn(() => {
        signal.resolve();
        return gate.promise.then(() => value);
      });
    deps.memory.buildContext = held(started.memory, { turns: [], memoryItems: [] });
    deps.agents.getAgent = held(started.agent, {
      instructions: 'i',
      modelClass: 'triage',
      tools: [ref('T1', 'send')],
    });
    deps.agents.listAgents = held(started.roster, { agents: [] });
    const acts = createRuntimeActivities(deps);
    const out = acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK });
    await Promise.all([started.memory.promise, started.agent.promise, started.roster.promise]);
    expect(state.sql.some((s) => s.includes(TASK_ROOM_SQL))).toBe(true);
    expect(deps.tools?.describeTools).not.toHaveBeenCalled();
    gate.resolve();
    await out;
    expect(deps.tools?.describeTools).toHaveBeenCalledTimes(1);
  });

  it('reads the room transcript while the tools are being described', async () => {
    const repliesRead = deferred<void>();
    const { pool } = countingPool(roomRows, (sql) => {
      if (sql.includes(REPLIES_SQL)) repliesRead.resolve();
    });
    const deps = baseDeps(pool, [ref('T1', 'send')]);
    const described = deferred<{ tools: DescribedTool[] }>();
    const describing = deferred<void>();
    deps.tools = {
      describeTools: vi.fn(() => {
        describing.resolve();
        return described.promise;
      }),
    };
    const acts = createRuntimeActivities(deps);
    const out = acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    await Promise.all([describing.promise, repliesRead.promise]);
    described.resolve({ tools: [] });
    expect((await out).context.roomMembers).toHaveLength(2);
  });

  it('checks out at most three pool clients at once', async () => {
    const { pool, state } = countingPool();
    const refs = [ref('rooms', 'list'), ref('skills', 'list')];
    const deps = baseDeps(pool, refs);
    deps.tools = {
      describeTools: vi.fn().mockResolvedValue({
        tools: [tool('rooms', 'list', 'rooms@1:list'), tool('skills', 'list', 'skills@1:list')],
      }),
    };
    const acts = createRuntimeActivities(deps);
    await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK });
    expect(state.peak).toBeLessThanOrEqual(3);
    expect(state.open).toBe(0);
  });
});

describe('buildContext error precedence', () => {
  const failing = (first: 'memory' | 'agent') => {
    const { pool } = countingPool();
    const deps = baseDeps(pool);
    const other = first === 'memory' ? 'agent' : 'memory';
    const late = deferred<never>();
    late.promise.catch(() => undefined);
    // The other read fails one macrotask after the first one does.
    const early = () => {
      setImmediate(() => late.reject(new Error(`${other} down`)));
      return Promise.reject(new Error(`${first} down`));
    };
    const later = () => late.promise;
    deps.memory.buildContext = vi.fn(first === 'memory' ? early : later);
    deps.agents.getAgent = vi.fn(first === 'agent' ? early : later);
    return deps;
  };

  it.each(['memory', 'agent'] as const)(
    'fails with the first of thread and agent to fail (%s first), as before',
    async (first) => {
      const acts = createRuntimeActivities(failing(first));
      const req = { userId: USER, agentId: AGENT, threadId: THREAD };
      await expect(acts.buildContext(req)).rejects.toThrow(`${first} down`);
    },
  );

  it('fails with the agent error over an earlier delegation-place error, as before', async () => {
    const placeFailed = deferred<void>();
    const { pool } = countingPool((sql) => {
      if (!sql.includes(TASK_ROOM_SQL)) return [];
      placeFailed.resolve();
      return new Error('place down');
    });
    const deps = baseDeps(pool);
    deps.agents.getAgent = vi.fn(() =>
      placeFailed.promise.then(nextTurn).then(() => Promise.reject(new Error('agent down'))),
    );
    const acts = createRuntimeActivities(deps);
    const req = { userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK };
    await expect(acts.buildContext(req)).rejects.toThrow('agent down');
    deps.agents.getAgent = baseDeps(pool).agents.getAgent;
    await expect(acts.buildContext(req)).rejects.toThrow('place down');
  });
});

describe('buildContext computer settings', () => {
  const COMPUTER_REFS = [ref('computer', 'click'), ref('computer', 'exec_root')];
  const run = async (
    settings: () => Promise<{ isolated: boolean; sharedEnabled: boolean; rootEnabled: boolean }>,
  ) => {
    const { pool } = countingPool();
    const warn = vi.fn();
    const computerRuntime = { getComputerSettings: vi.fn(settings) };
    const deps: RuntimeActivityDeps = {
      ...baseDeps(pool, COMPUTER_REFS),
      ...{ computerConfigured: true, computerRuntime, logger: { warn } },
    };
    deps.tools = {
      describeTools: vi.fn().mockResolvedValue({
        tools: [
          tool('computer', 'click', 'computer@1:click'),
          tool('computer', 'exec_root', 'computer@1:exec_root'),
        ],
      }),
    };
    const out = await createRuntimeActivities(deps).buildContext({
      userId: USER,
      agentId: AGENT,
      threadId: THREAD,
    });
    const events = warn.mock.calls.map((c) => (c[0] as { event: string }).event);
    return { out, calls: computerRuntime.getComputerSettings.mock.calls.length, events };
  };

  it('reads the settings once for the root gate and the placement', async () => {
    const placement = { isolated: true, sharedEnabled: false, rootEnabled: true };
    const { out, calls } = await run(() => Promise.resolve(placement));
    expect(calls).toBe(1);
    expect(out.tools.map((t) => t.toolRef)).toContain('computer@1:exec_root');
    expect(out.context.computer).toEqual(placement);
  });

  it('on a failed read hides exec_root and reports the placement unknown, from one call', async () => {
    const { out, calls, events } = await run(() => Promise.reject(new Error('timeout')));
    expect(calls).toBe(1);
    expect(out.tools.map((t) => t.toolRef)).not.toContain('computer@1:exec_root');
    expect(out.context.computer).toBe('unknown');
    expect(events).toEqual(
      expect.arrayContaining(['computer.root_disabled', 'computer.settings_unreadable']),
    );
  });
});

describe('buildContext cancelled tasks', () => {
  const EARLIER_SQL = 'AS by_user';
  const TOOLS_SQL = "type = 'tool.outcome'";
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  const turn = (role: string, text: string, minute: number) => ({
    role,
    text,
    createdAt: at(minute).toISOString(),
  });
  const task = (id: string, status: string, text: string, minute: number, byUser = false) => ({
    ...{ id, status, text, occurred_at: at(minute), by_user: byUser },
  });

  const run = async (earlier: unknown[]) => {
    const toolParams: unknown[] = [];
    const { pool } = countingPool((sql, params) => {
      if (sql.includes(EARLIER_SQL)) return earlier;
      if (!sql.includes(TOOLS_SQL)) return [];
      toolParams.push(params);
      return [{ tool_ref: 'files@1:write' }, { tool_ref: 'files@1:write' }, { tool_ref: 'x@1:y' }];
    });
    const deps = baseDeps(pool);
    const history = [turn('user', 'first', 1), turn('agent', 'reply', 2)];
    deps.memory.buildContext = vi.fn().mockResolvedValue({ turns: history, memoryItems: [] });
    const req = { userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK };
    const out = await createRuntimeActivities(deps).buildContext(req);
    return { turns: out.context.turns, toolParams };
  };

  it('tells the agent not to redo the stopped work when no action had completed', () => {
    expect(stopNote([])).toBe(
      'The user stopped your previous work here; no actions had completed.' +
        ' Do not continue or redo the stopped work unless the user asks for it again.',
    );
  });

  it('keeps the messages of cancelled tasks and notes that the user stopped the work', async () => {
    const out = await run([
      task('C3', 'cancelled', 'queued two', 5),
      task('C2', 'cancelled', 'running one', 4, true),
      task('D1', 'done', 'first', 1),
      task('C0', 'cancelled', 'too old', 0),
    ]);
    expect(out.turns).toEqual([
      turn('user', 'first', 1),
      turn('agent', 'reply', 2),
      turn('user', 'running one', 4),
      turn('user', 'queued two', 5),
      turn(
        'system',
        'The user stopped your previous work here; 3 actions had completed: files@1:write, x@1:y.' +
          ' Do not continue or redo the stopped work unless the user asks for it again.',
        5,
      ),
    ]);
    expect(out.toolParams).toEqual([[['C3', 'C2']]]);
  });

  it('adds no note when the task before this one was not stopped by the user', async () => {
    const out = await run([task('D3', 'done', 'later', 6), task('C2', 'cancelled', 'gone', 4)]);
    expect(out.turns.map((t) => t.text)).toEqual(['first', 'reply', 'gone']);
    expect(out.toolParams).toEqual([]);
  });
});

describe('buildContext routine delivery', () => {
  const [ROUTINE, NEW_THREAD] = ['01ARZ3NDEKTSV4RRFFQ69G5FB0', '01ARZ3NDEKTSV4RRFFQ69G5FB3'];
  const ROUTINE_SQL = 'FROM scheduling.routine';
  const run = async (routineId: string | null) => {
    const { pool, state } = countingPool((sql) => {
      if (sql.includes('routine_id FROM runtime.task'))
        return [{ definition_version: 3, routine_id: routineId }];
      if (!sql.includes(ROUTINE_SQL)) return [];
      return [{ name: 'Digest', delivery: 'chat', delivery_room_id: null }];
    });
    const deps = { ...baseDeps(pool), newId: () => NEW_THREAD };
    const req = { userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK };
    return { out: await createRuntimeActivities(deps).buildContext(req), sql: state.sql };
  };

  it('a routine task carries where its result is delivered', async () => {
    const { out } = await run(ROUTINE);
    const delivery = { kind: 'chat', threadId: NEW_THREAD, routineId: ROUTINE };
    expect(out.context.routineDelivery).toEqual({ ...delivery, routineName: 'Digest' });
  });

  it('a task that is not a routine run reads no routine and carries no delivery', async () => {
    const { out, sql } = await run(null);
    expect(out.context.routineDelivery).toBeUndefined();
    expect(sql.some((s) => s.includes(ROUTINE_SQL))).toBe(false);
  });
});
