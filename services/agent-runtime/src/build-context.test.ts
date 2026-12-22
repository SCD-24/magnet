import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { DescribedTool, RuntimeActivityDeps, ToolRef } from './activities.js';
import { allInOrder } from './build-context.js';
import {
  USER,
  THREAD,
  AGENT,
  TASK,
  TASK_ROOM_SQL,
  REPLIES_SQL,
  nextTurn,
  countingPool,
  roomRows,
  baseDeps,
} from './build-context-fixtures.js';

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

describe('allInOrder', () => {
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
    deps.memory = {
      buildContext: vi.fn().mockResolvedValue({
        turns: [{ role: 'agent', text: 'earlier', createdAt: 't1' }],
        memoryItems: [],
      }),
    };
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

describe('buildContext effort and thread goal', () => {
  const GOAL_SQL = 'FROM runtime.thread_state';
  const run = async (effort: string, rows: unknown[]) => {
    const { pool } = countingPool((sql) => (sql.includes(GOAL_SQL) ? rows : []));
    const deps = baseDeps(pool);
    const agent = { instructions: 'i', modelClass: 'triage', effort };
    deps.agents.getAgent = vi.fn().mockResolvedValue(agent);
    const req = { userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK };
    return createRuntimeActivities(deps).buildContext(req);
  };

  it("carries the agent's effort and the thread's goal", async () => {
    const out = await run('low', [{ goal: 'ship it' }]);
    expect(out.effort).toBe('low');
    expect(out.context.threadGoal).toBe('ship it');
  });

  it.each([
    ['no state row', '', []],
    ['a null goal and an unknown effort', 'extreme', [{ goal: null }]],
  ])('sets neither with %s', async (_name, effort, rows) => {
    const out = await run(effort, rows);
    expect(out).not.toHaveProperty('effort');
    expect(out.context).not.toHaveProperty('threadGoal');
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
