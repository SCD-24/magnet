import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { BrainLessonGroup } from '@magnet/api-contract';
import { GroupKind } from '@magnet/guard-proto';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createAdminHandlers } from './admin.js';
import { createBrainAdminHandlers } from './brain-admin.js';

const BAD_USER = 'not-a-ulid';
const MEMORY = '01HXXXXXXXXXXXXXXXXXXXXXXX';

const pool = {
  connect: () => {
    throw new Error('database must not be reached');
  },
} as unknown as pg.Pool;
const brain = createBrainAdminHandlers(pool, createLogger('brain-admin-test', 'silent'));
const memory = createAdminHandlers(pool);
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;

async function errorOf(p: Promise<unknown>): Promise<[Code, string] | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => [ConnectError.from(e).code, ConnectError.from(e).rawMessage],
  );
}

describe('user_id check shared by the admin services', () => {
  const calls = {
    listLessons: () =>
      brain.listLessons(
        { userId: BAD_USER, groupBy: GroupKind.TOOL, includeArchived: false },
        platform,
      ),
    stats: () => brain.stats({ userId: BAD_USER }, platform),
    listThresholds: () => brain.listThresholds({ userId: BAD_USER }, platform),
    deleteMemory: () =>
      memory.deleteMemory({ userId: BAD_USER, memoryId: MEMORY, agentId: '' }, platform),
  };

  it.each(Object.entries(calls))('%s refuses a non-ULID user_id', async (_name, call) => {
    expect(await errorOf(call())).toEqual([Code.InvalidArgument, 'user_id must be a ULID']);
  });
});

describe('listLessons with an empty or missing program', () => {
  const USER = '01HXXXXXXXXXXXXXXXXXXXXXXY';
  const TOOL = 'computer@1:exec';
  const row = (id: string, program: string | null) => ({
    ...{ id, tool: TOOL, program, subcommand: null, shape_key: TOOL, error_class: 'exit:1' },
    ...{ kind: 'fix', fix: { added: ['c'] }, state: 'active', pinned: false, user_text: null },
    ...{ tasks_seen: 2, worked: 1, failed: 0, last_used: null, clean_evidence: true, version: 1 },
    ...{ first_seen: new Date(0), last_seen: new Date(0), task_count: 1, paused: false },
  });
  const rows = [row('l1', ''), row('l2', null), row('l3', 'git')];
  const listingPool = {
    connect: () => ({
      query: (sql: string) => {
        const listed = sql.includes('FROM brain.lesson l');
        return Promise.resolve({ rows: listed ? rows : [], rowCount: 0 });
      },
      release: () => undefined,
    }),
  } as unknown as pg.Pool;
  const handlers = createBrainAdminHandlers(
    listingPool,
    createLogger('brain-admin-test', 'silent'),
  );
  const list = (groupBy: GroupKind) =>
    handlers.listLessons({ userId: USER, groupBy, includeArchived: false }, platform);

  it('groups an empty program under its tool, like a missing one', async () => {
    const { groups, lessons } = await list(GroupKind.PROGRAM);
    const names = groups.map((g) => [g.group.kind, g.group.name, g.lessonCount]);
    expect(names).toEqual([
      [GroupKind.TOOL, TOOL, 2],
      [GroupKind.PROGRAM, 'git', 1],
    ]);
    expect(lessons.map((l) => l.group.name)).toEqual([TOOL, TOOL, 'git']);
  });

  it('never returns a group the API contract rejects', async () => {
    for (const by of [GroupKind.TOOL, GroupKind.PROGRAM]) {
      const { groups, lessons } = await list(by);
      for (const g of [...groups.map((t) => t.group), ...lessons.map((l) => l.group)]) {
        expect(g.name).not.toBe('');
        expect(BrainLessonGroup.safeParse({ kind: 'tool', name: g.name }).success).toBe(true);
      }
    }
  });

  it('words the template with the tool when the program is empty', async () => {
    const { lessons } = await list(GroupKind.TOOL);
    const template = (id: string) => lessons.find((l) => l.id === id)?.template;
    expect(template('l1')).toBe(template('l2'));
    expect(template('l1')).toBe(`When ${TOOL} fails with exit:1, add c.`);
  });
});
