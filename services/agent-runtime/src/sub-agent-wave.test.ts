import type { SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEV_SETTING_FALLBACK, loadDevSettings } from './dev-settings.js';
import type { Parent } from './sub-agent-types.js';
import { insertWaveWidth, waveRefusal, waveWidth } from './sub-agent-wave.js';
import type { WaveWidthDeps } from './sub-agent-wave.js';

vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) => fn({}),
}));
vi.mock('./dev-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dev-settings.js')>()),
  loadDevSettings: vi.fn(),
}));

const IDS = { userId: 'user-1', agentId: 'agent-1' };
const PLAN = '01JPLAN0000000000000000000';
const WAVE_FULL =
  'plan_task: the wave is full: as many sub-agents of this plan are running as may run at once; spawn this task again when one of them has ended';
const SAME = 'plan_task: a sub-agent is already building this task';
const CLASH =
  'plan_task: task n2-test is still being built and names some of the same files; wait for it or change the plan';
const LEAD: Parent = {
  task: {
    hop: 0,
    correlationId: null,
    threadId: undefined,
    delegationDepth: 0,
    parentInRoom: false,
  },
  sub: undefined,
};

type Settings = Awaited<
  ReturnType<NonNullable<WaveWidthDeps['computerRuntime']>['getComputerSettings']>
>;

/** What the user's wave_width reads as: a number, null for unset, or an Error for a failed read. */
function setting(waveWidthSet: number | Error | null): void {
  vi.mocked(loadDevSettings).mockImplementation(() =>
    waveWidthSet instanceof Error
      ? Promise.reject(waveWidthSet)
      : Promise.resolve({ ...DEV_SETTING_FALLBACK, waveWidth: waveWidthSet }),
  );
}

beforeEach(() => {
  vi.mocked(loadDevSettings).mockReset();
  setting(null);
});

function widthDeps(settings: Settings | Error, waveWidthLimit = 16) {
  const warn = vi.fn();
  const getComputerSettings = vi.fn(() =>
    settings instanceof Error ? Promise.reject(settings) : Promise.resolve(settings),
  );
  const deps: WaveWidthDeps = {
    pool: {} as WaveWidthDeps['pool'],
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50, waveWidth: waveWidthLimit },
    computerRuntime: { getComputerSettings },
    logger: { warn },
  };
  return { deps, warn, getComputerSettings };
}

describe('waveWidth', () => {
  it('is the configured width alone without a client, and 2 when none is configured', async () => {
    expect(
      await waveWidth(
        {
          pool: {} as WaveWidthDeps['pool'],
          limits: { maxConcurrent: 1, maxDepth: 1, maxTotal: 1, waveWidth: 5 },
        },
        IDS,
      ),
    ).toBe(5);
    expect(await waveWidth({ pool: {} as WaveWidthDeps['pool'] }, IDS)).toBe(2);
  });

  it('takes the width of the setting, even above the deployment value, capped by memory', async () => {
    const big = { isolated: true, bootedMemMib: 16_384 };
    setting(1);
    expect(await waveWidth(widthDeps(big, 2).deps, IDS)).toBe(1);
    setting(4);
    expect(await waveWidth(widthDeps(big, 2).deps, IDS)).toBe(4);
    expect(await waveWidth(widthDeps({ isolated: true, bootedMemMib: 4096 }, 2).deps, IDS)).toBe(2);
    expect(loadDevSettings).toHaveBeenCalledWith(expect.anything(), IDS.agentId, null);
  });

  it('takes the deployment width when the setting is unset', async () => {
    setting(null);
    expect(await waveWidth(widthDeps({ isolated: true, bootedMemMib: 16_384 }, 2).deps, IDS)).toBe(
      2,
    );
  });

  it('takes the deployment width and logs once when the setting read fails', async () => {
    setting(new Error('db down'));
    const { deps, warn } = widthDeps({ isolated: true, bootedMemMib: 65_536 }, 2);
    expect(await waveWidth(deps, IDS)).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'sub_agent.wave_setting_unreadable', reason: 'db down' }),
      expect.any(String),
    );
  });

  it('is lowered to one per 2048 MiB of memory and never below one', async () => {
    for (const [memMib, expected] of [
      [2048, 1],
      [4096, 2],
      [8192, 4],
      [1024, 1],
      [65_536, 16],
    ] as const) {
      const { deps } = widthDeps({ isolated: true, bootedMemMib: memMib });
      expect(await waveWidth(deps, IDS)).toBe(expected);
    }
  });

  it('never raises the configured width', async () => {
    const { deps } = widthDeps({ isolated: true, bootedMemMib: 65_536 }, 3);
    expect(await waveWidth(deps, IDS)).toBe(3);
  });

  it('prefers the boot size, then the stored size of an isolated VM, then the default size', async () => {
    const all = { memMib: 4096, bootedMemMib: 2048, defaultMemMib: 8192 };
    expect(await waveWidth(widthDeps({ isolated: true, ...all }).deps, IDS)).toBe(1);
    const stored = { isolated: true, memMib: 4096, defaultMemMib: 8192 };
    expect(await waveWidth(widthDeps(stored).deps, IDS)).toBe(2);
    const shared = { isolated: false, memMib: 4096, defaultMemMib: 8192 };
    expect(await waveWidth(widthDeps(shared).deps, IDS)).toBe(4);
  });

  it('asks for the agent with a timeout', async () => {
    const { deps, getComputerSettings } = widthDeps({ isolated: true, bootedMemMib: 4096 });
    await waveWidth(deps, IDS);
    expect(getComputerSettings).toHaveBeenCalledWith(IDS, { timeoutMs: expect.any(Number) });
  });

  it('keeps the configured width and warns when the read fails or knows no size', async () => {
    const failed = widthDeps(new Error('unavailable'), 4);
    expect(await waveWidth(failed.deps, IDS)).toBe(4);
    expect(failed.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'sub_agent.wave_memory_unreadable', reason: 'unavailable' }),
      expect.any(String),
    );
    const empty = widthDeps({ isolated: false }, 4);
    expect(await waveWidth(empty.deps, IDS)).toBe(4);
  });
});

describe('insertWaveWidth', () => {
  const named: SpawnToolInput = {
    ...{ name: 'n', brief: 'b', tools: [], skills: [] },
    plan_task: { plan: PLAN, task: 'n1-build' },
  };
  const input = { userId: IDS.userId, parentAgentId: IDS.agentId };

  it('reads the width for a plan task spawn only', async () => {
    const { deps, getComputerSettings } = widthDeps({ isolated: true, bootedMemMib: 4096 });
    expect(await insertWaveWidth(deps, input, { call: named })).toEqual({ waveWidth: 2 });
    const plain = { ...named, plan_task: undefined } as SpawnToolInput;
    expect(await insertWaveWidth(deps, input, { call: plain })).toEqual({});
    expect(await insertWaveWidth(deps, input, { call: named, review: {} })).toEqual({});
    expect(getComputerSettings).toHaveBeenCalledTimes(1);
    expect(loadDevSettings).toHaveBeenCalledTimes(1);
  });
});

function client(rows: { count?: number; busy?: { task: string; same: boolean } }) {
  const query = vi.fn((text: string) => {
    let found: unknown[] = [{}];
    if (text.includes('count(*)')) found = [{ n: rows.count ?? 0 }];
    else if (text.includes('plan_paths_overlap'))
      found = rows.busy === undefined ? [] : [rows.busy];
    return Promise.resolve({ rows: found, rowCount: found.length });
  });
  return { c: { query } as unknown as pg.PoolClient, query };
}

const call = (task: string): SpawnToolInput => ({
  ...{ name: 'n', brief: 'b', tools: [], skills: [] },
  plan_task: { plan: PLAN, task },
});

describe('waveRefusal', () => {
  it('runs no query for a call without a plan task', async () => {
    const { c, query } = client({});
    const plain = { name: 'n', brief: 'b', tools: [], skills: [] };
    expect(await waveRefusal(c, plain, 2, LEAD)).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('takes the plan limit lock with the plan id before any count or join', async () => {
    const { c, query } = client({});
    expect(await waveRefusal(c, call('n1-build'), 2, LEAD)).toBeUndefined();
    const [first, second, third] = query.mock.calls as unknown as [string, unknown[]][];
    expect(first[0]).toContain('pg_advisory_xact_lock(hashtextextended(');
    expect(first[0]).toContain("'plans:' || p.user_id || ':' || p.agent_id, 0");
    expect(first[1]).toEqual([PLAN]);
    expect(second?.[0]).toContain('count(*)');
    expect(second?.[1]).toEqual([PLAN]);
    expect(third?.[0]).toContain('plan_paths_overlap');
    expect(third?.[1]).toEqual([PLAN, 'n1-build']);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('refuses when as many task sub-agents run as the width allows', async () => {
    expect(await waveRefusal(client({ count: 2 }).c, call('n1-build'), 2, LEAD)).toBe(WAVE_FULL);
    expect(await waveRefusal(client({ count: 1 }).c, call('n1-build'), 2, LEAD)).toBeUndefined();
    expect(await waveRefusal(client({ count: 1 }).c, call('n1-build'), 1, LEAD)).toBe(WAVE_FULL);
  });

  it('refuses a clash with a running task and a second sub-agent for the same task', async () => {
    const clash = client({ busy: { task: 'n2-test', same: false } });
    expect(await waveRefusal(clash.c, call('n1-build'), 2, LEAD)).toBe(CLASH);
    const same = client({ busy: { task: 'n1-build', same: true } });
    expect(await waveRefusal(same.c, call('n1-build'), 2, LEAD)).toBe(SAME);
  });

  it('lets a helper of its parent task through without a query', async () => {
    const { c, query } = client({ count: 9 });
    const parent = { ...LEAD, sub: { id: 's1', planId: PLAN, planTaskId: 'n1-build' } } as Parent;
    expect(await waveRefusal(c, call('n1-build'), 1, parent)).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });
});
