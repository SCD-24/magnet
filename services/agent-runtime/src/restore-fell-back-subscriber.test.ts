import { Code, ConnectError } from '@connectrpc/connect';
import { RESTORE_FELL_BACK_EVENT } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import {
  RESTORE_FELL_BACK_CURSOR_NAME,
  createRestoreFellBackSubscriber,
  handleRestoreFellBack,
  noticeKind,
} from './restore-fell-back-subscriber.js';
import type { RoutingDeps } from './routing.js';
import type { EventSubscriberSpec, SubscriberDeps } from './subscriber.js';

const specs = vi.hoisted(() => [] as EventSubscriberSpec[]);
vi.mock('./subscriber.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./subscriber.js')>();
  return {
    ...actual,
    createEventSubscriberFromNow: (deps: SubscriberDeps, spec: EventSubscriberSpec) => {
      specs.push(spec);
      return actual.createEventSubscriberFromNow(deps, spec);
    },
  };
});

const threads = vi.hoisted(() => new Map<string, string | null>());
vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  latestAgentThread: (_c: unknown, _user: string, agent: string) =>
    Promise.resolve(threads.get(agent) ?? null),
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) =>
    fn((_pool as { client: unknown }).client),
}));

const OWNER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const [A1, A2] = ['01ARZ3NDEKTSV4RRFFQ69G5FB1', '01ARZ3NDEKTSV4RRFFQ69G5FB2'];
const [T1, T2] = ['01ARZ3NDEKTSV4RRFFQ69G5FC1', '01ARZ3NDEKTSV4RRFFQ69G5FC2'];
const VM = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FD1';

interface Inserted {
  id: string;
  agent: string;
  payload: Record<string, unknown>;
  user: string;
}

/** Deps with a recording client; `missing` agents answer NotFound; `failing` agents' insert throws. */
function setup(opts: { agents?: string[]; missing?: string[]; failing?: string[] } = {}) {
  const inserted: Inserted[] = [];
  const queries: string[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push(sql);
      if (sql.includes('FROM registry.agent')) {
        return Promise.resolve({ rows: (opts.agents ?? [A1, A2]).map((id) => ({ id })) });
      }
      if ((opts.failing ?? []).includes(params[1] as string))
        return Promise.reject(new Error('boom'));
      inserted.push({
        id: params[0] as string,
        agent: params[1] as string,
        payload: JSON.parse(params[2] as string) as Record<string, unknown>,
        user: params[3] as string,
      });
      return Promise.resolve({ rows: [] });
    },
  };
  const warn = vi.fn();
  const error = vi.fn();
  const logger = { ...createLogger('test', 'silent'), warn, error };
  let n = 0;
  const deps = {
    pool: { client } as unknown as pg.Pool,
    logger,
    newId: () => `NEW${++n}`,
    agents: {
      getAgent: ({ agentId }: { agentId: string }) =>
        (opts.missing ?? []).includes(agentId)
          ? Promise.reject(new ConnectError('gone', Code.NotFound))
          : Promise.resolve({ id: agentId }),
    },
  } as unknown as RoutingDeps;
  return { deps, inserted, queries, warn, error };
}

const row = (payload: unknown, id = EVENT) => ({ id, user_id: OWNER, payload });
const shared = (reason: string) => ({ vm_id: VM, reason, kind: 'shared', agent_id: null });
const isolated = (reason: string, agent = A1) => ({
  vm_id: VM,
  reason,
  kind: 'isolated',
  agent_id: agent,
});

describe('noticeKind', () => {
  it.each([
    ['identity_renewal', 'routine'],
    ['no_snapshot', 'fallback'],
    ['snapshot_refused', 'fallback'],
    ['something_new', 'fallback'],
  ])('maps %s to %s', (reason, kind) => {
    expect(noticeKind(reason)).toBe(kind);
  });
});

describe('handleRestoreFellBack', () => {
  beforeEach(() => {
    threads.clear();
    threads.set(A1, T1);
    threads.set(A2, T2);
  });

  it('writes one routine notice for a renewal on an isolated VM, in that agent only', async () => {
    const s = setup();
    expect(await handleRestoreFellBack(s.deps, row(isolated('identity_renewal')))).toBe(true);
    expect(s.inserted).toEqual([
      {
        id: 'NEW1',
        agent: A1,
        user: OWNER,
        payload: { threadId: T1, kind: 'routine', sourceEventId: EVENT },
      },
    ]);
  });

  it('writes a fallback notice for a fallback reason and for an unknown reason', async () => {
    for (const reason of ['owner_mismatch', 'a_reason_from_the_future']) {
      const s = setup();
      await handleRestoreFellBack(s.deps, row(isolated(reason)));
      expect(s.inserted.map((i) => i.payload['kind'])).toEqual(['fallback']);
    }
  });

  it('writes one notice per agent of the user for a shared VM', async () => {
    const s = setup();
    await handleRestoreFellBack(s.deps, row(shared('no_snapshot')));
    expect(s.inserted.map((i) => [i.agent, i.payload['threadId']])).toEqual([
      [A1, T1],
      [A2, T2],
    ]);
  });

  it('copies no payload field into the notice but the kind it derives', async () => {
    const s = setup();
    const payload = { ...isolated('no_snapshot'), text: 'hello', threadId: 'attacker' };
    await handleRestoreFellBack(s.deps, row(payload));
    expect(s.inserted[0]?.payload).toEqual({
      threadId: T1,
      kind: 'fallback',
      sourceEventId: EVENT,
    });
  });

  it('skips an agent with no thread, and never creates one', async () => {
    threads.delete(A2);
    const s = setup();
    await handleRestoreFellBack(s.deps, row(shared('no_snapshot')));
    expect(s.inserted.map((i) => i.agent)).toEqual([A1]);
    expect(s.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'restore_fell_back.no_thread', agentId: A2 }),
      expect.any(String),
    );
  });

  it('skips an agent the registry does not know (deleted, archived or another user)', async () => {
    const s = setup({ missing: [A1] });
    await handleRestoreFellBack(s.deps, row(isolated('no_snapshot')));
    expect(s.inserted).toEqual([]);
    expect(s.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'restore_fell_back.no_agent' }),
      expect.any(String),
    );
  });

  it('lets one failing target not stop the rest, and logs ids only', async () => {
    const s = setup({ failing: [A1] });
    expect(await handleRestoreFellBack(s.deps, row(shared('no_snapshot')))).toBe(true);
    expect(s.inserted.map((i) => i.agent)).toEqual([A2]);
    const [fields] = s.error.mock.calls[0] ?? [];
    expect(fields).toMatchObject({
      event: 'restore_fell_back.notice_failed',
      eventId: EVENT,
      agentId: A1,
    });
  });

  it('skips and logs only the event id for an invalid payload', async () => {
    const bad = [
      null,
      {},
      { ...isolated('x'), vm_id: 'nope' },
      { ...isolated('x'), kind: 'both' },
      { ...isolated('x'), reason: '' },
      { vm_id: VM, reason: 'x', kind: 'shared', agent_id: A1 },
      { vm_id: VM, reason: 'x', kind: 'isolated', agent_id: null },
    ];
    for (const payload of bad) {
      const s = setup();
      expect(await handleRestoreFellBack(s.deps, row(payload))).toBe(true);
      expect(s.inserted).toEqual([]);
      expect(s.warn).toHaveBeenCalledWith(
        { event: 'restore_fell_back.invalid', eventId: EVENT, agentId: undefined },
        expect.any(String),
      );
    }
  });

  it('inserts with ON CONFLICT DO NOTHING on the per-thread source event key, so a replay adds nothing', async () => {
    const s = setup();
    await handleRestoreFellBack(s.deps, row(isolated('no_snapshot')));
    const insert = s.queries.find((q) => q.includes('INSERT INTO event_log.event')) ?? '';
    expect(insert).toContain("'thread.computer_restarted'");
    expect(insert).toMatch(
      /ON CONFLICT \(user_id, \(payload->>'threadId'\), \(payload->>'sourceEventId'\)\)/,
    );
    expect(insert).toContain('DO NOTHING');
    expect(insert).toContain("'agent-runtime', 'system'");
  });
});

describe('createRestoreFellBackSubscriber', () => {
  it('selects only system computer.restore_fell_back events under its own cursor', () => {
    createRestoreFellBackSubscriber({
      pool: {} as pg.Pool,
      listenClientFactory: () => Promise.reject(new Error('not listening')),
      logger: createLogger('test', 'silent'),
    } as unknown as SubscriberDeps);
    const spec = specs.at(-1);
    expect(spec?.cursorName).toBe(RESTORE_FELL_BACK_CURSOR_NAME);
    expect(spec?.types).toEqual([RESTORE_FELL_BACK_EVENT]);
    expect(spec?.skipHandledReplays).toBe(true);
    expect(spec?.selectSql).toContain("'system'");
  });
});
