import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startContextHarness } from './context-harness.js';
import type { ContextHarness } from './context-harness.js';
import { asTenant, hasDb, inTx, openPool, unique } from './retrieval/retrieval-harness.js';
import {
  MAX_FORK_PARENTS,
  selectTurns,
  SUMMARY_HEADER,
  SUMMARY_NOTE,
  SUMMARY_TAG,
} from './thread-turns.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');
const at = (seconds: number): Date => new Date(BASE + seconds * 1000);

interface State {
  agent?: string | null;
  summary?: string;
  until?: Date;
  labels?: string[];
  labelsUntil?: Date;
  parent?: string;
  cutoff?: Date;
}

describe.skipIf(!hasDb)('selectTurns with thread state (requires DATABASE_URL)', () => {
  const [user, stranger, agent, peer] = [unique(), unique(), unique(), unique()];
  let pool: pg.Pool;

  beforeAll(() => {
    pool = openPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  const scenario = (fn: (c: pg.PoolClient) => Promise<void>): Promise<void> =>
    inTx(pool, user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]);
      for (const id of [agent, peer]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, user],
        );
      }
      await fn(c);
    });

  async function turn(
    c: pg.PoolClient,
    thread: string,
    seconds: number,
    text: string,
    { owner = user, by = agent, micros = 0 } = {},
  ): Promise<void> {
    await c.query(
      `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, created_at)
       VALUES ($1, $2, $3, $4, 'user', $5, $6::timestamptz + make_interval(secs => $7::int / 1e6))`,
      [unique(), owner, thread, by, text, at(seconds), micros],
    );
  }

  async function state(c: pg.PoolClient, thread: string, s: State, owner = user): Promise<void> {
    await c.query(
      `INSERT INTO runtime.thread_state
         (thread_id, user_id, agent_id, summary, summary_until, parent_thread_id, parent_cutoff_at,
          summary_taint, summary_taint_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ...[thread, owner, s.agent === undefined ? agent : s.agent],
        ...[s.summary ?? null, s.until ?? null, s.parent ?? null, s.cutoff ?? null],
        ...[s.labels ?? null, s.labelsUntil ?? null],
      ],
    );
  }

  const read = async (c: pg.PoolClient, thread: string, limit = 50): Promise<string[]> =>
    (await selectTurns(c, agent, thread, limit)).map((t) => t.content);
  const summary = (text: string): string =>
    `<${SUMMARY_TAG}>\n${SUMMARY_HEADER}\n${SUMMARY_NOTE}\n${text}\n</${SUMMARY_TAG}>`;

  it('replaces turns up to summary_until, to the millisecond, with a tainted summary', () =>
    scenario(async (c) => {
      const thread = unique();
      await turn(c, thread, 1, 'old');
      await turn(c, thread, 2, 'edge', { micros: 400 });
      await turn(c, thread, 3, 'new');
      await state(c, thread, { summary: 'recap', until: at(2) });
      const turns = await selectTurns(c, agent, thread, 50);
      expect(turns.map((t) => t.content)).toEqual([summary('recap'), 'new']);
      expect(turns[0]).toEqual({
        role: 'user',
        content: summary('recap'),
        created_at: at(2),
        taint: ['web'],
        taint_complete: false,
        origin: [],
      });
    }));

  it.each([
    ['no stored labels', {}, ['web']],
    ['empty labels for the same summary', { labels: [], labelsUntil: at(2) }, []],
  ])('serves the summary with %s', (_name, stored, expected) =>
    scenario(async (c) => {
      const thread = unique();
      await turn(c, thread, 1, 'old');
      await state(c, thread, { summary: 'recap', until: at(2), ...stored });
      const [first] = await selectTurns(c, agent, thread, 50);
      expect(first?.taint).toEqual(expected);
      expect(first?.taint_complete).toBe(false);
    }),
  );

  it('serves each turn with its taint_complete: true only for a stored true', () =>
    scenario(async (c) => {
      const thread = unique();
      const stored = [true, false, null];
      for (const [i, flag] of stored.entries()) {
        await turn(c, thread, i + 1, `t${i}`);
        await c.query(
          'UPDATE history.interaction_turn SET taint_complete = $1 WHERE thread_id = $2 AND content = $3',
          [flag, thread, `t${i}`],
        );
      }
      const turns = await selectTurns(c, agent, thread, 50);
      expect(turns.map((t) => [t.content, t.taint_complete])).toEqual([
        ['t0', true],
        ['t1', false],
        ['t2', null],
      ]);
    }));

  it('counts the summary toward the limit and keeps the newest turn', () =>
    scenario(async (c) => {
      const thread = unique();
      for (const i of [2, 3, 4]) await turn(c, thread, i, `t${i}`);
      await state(c, thread, { summary: 'recap', until: at(1) });
      expect(await read(c, thread, 3)).toEqual([summary('recap'), 't3', 't4']);
      expect(await read(c, thread, 1)).toEqual(['t4']);
    }));

  it('shows parents up to their cutoffs, with their summaries, merged before the limit', () =>
    scenario(async (c) => {
      const [child, parent, root] = [unique(), unique(), unique()];
      await turn(c, root, 1, 'root-covered');
      await turn(c, root, 3, 'root-kept');
      await turn(c, root, 6, 'root-after-fork');
      await turn(c, parent, 5, 'parent-kept', { micros: 400 });
      await turn(c, parent, 8, 'parent-after-fork');
      await turn(c, parent, 4, 'peer-in-parent', { by: peer });
      await turn(c, child, 7, 'child');
      await state(c, root, { summary: 'root recap', until: at(2) });
      await state(c, parent, { parent: root, cutoff: at(4) });
      await state(c, child, { parent, cutoff: at(5) });
      const all = [summary('root recap'), 'root-kept', 'parent-kept', 'child'];
      expect(await read(c, child)).toEqual(all);
      expect(await read(c, child, 3)).toEqual([all[0], 'parent-kept', 'child']);
    }));

  it('ignores a parent summary that reaches past the fork cutoff', () =>
    scenario(async (c) => {
      const [child, parent] = [unique(), unique()];
      await turn(c, parent, 1, 'before');
      await state(c, parent, { summary: 'has later content', until: at(9) });
      await state(c, child, { parent, cutoff: at(2) });
      expect(await read(c, child)).toEqual(['before']);
    }));

  it("the child's summary also covers inherited turns and parent summaries", () =>
    scenario(async (c) => {
      const [child, parent] = [unique(), unique()];
      await turn(c, parent, 2, 'inherited');
      await turn(c, child, 5, 'child');
      await state(c, parent, { summary: 'parent recap', until: at(1) });
      await state(c, child, { parent, cutoff: at(3), summary: 'all', until: at(4) });
      expect(await read(c, child)).toEqual([summary('all'), 'child']);
    }));

  it(`follows at most ${MAX_FORK_PARENTS} parents`, () =>
    scenario(async (c) => {
      const chain = Array.from({ length: MAX_FORK_PARENTS + 2 }, () => unique());
      for (const [i, id] of chain.entries()) {
        await turn(c, id, 20 - i, `d${i}`);
        const parent = chain[i + 1];
        if (parent !== undefined) await state(c, id, { parent, cutoff: at(20 - i) });
      }
      const texts = await read(c, chain[0] as string);
      expect(texts).toEqual(['d5', 'd4', 'd3', 'd2', 'd1', 'd0']);
    }));

  it('reads each thread of a parent cycle once', () =>
    scenario(async (c) => {
      const [one, two] = [unique(), unique()];
      await turn(c, one, 1, 'one');
      await turn(c, two, 2, 'two');
      await state(c, one, { parent: two, cutoff: at(9) });
      await state(c, two, { parent: one, cutoff: at(9) });
      expect(await read(c, one)).toEqual(['one', 'two']);
    }));

  it.each([
    ["another agent's", peer],
    ["a room's", null],
  ])('leaves out %s parent thread', (_name, owner) =>
    scenario(async (c) => {
      const [child, parent] = [unique(), unique()];
      await turn(c, parent, 1, 'foreign');
      await turn(c, child, 2, 'child');
      await state(c, parent, { agent: owner, summary: 'foreign recap', until: at(0) });
      await state(c, child, { parent, cutoff: at(1) });
      expect(await read(c, child)).toEqual(['child']);
    }),
  );

  it("never reads another user's parent, as the memory-engine role", () =>
    scenario(async (c) => {
      const [child, parent] = [unique(), unique()];
      await asTenant(c, stranger);
      await turn(c, parent, 1, 'theirs', { owner: stranger });
      await state(c, parent, { agent: null, summary: 'secret', until: at(0) }, stranger);
      await asTenant(c, user);
      await turn(c, child, 2, 'child');
      await state(c, child, { parent, cutoff: at(1) });
      await c.query('SET LOCAL ROLE memory_engine_reader');
      expect(await read(c, child)).toEqual(['child']);
    }));

  it('BuildContext serves the summary turn with its taint', async () => {
    const h: ContextHarness = await startContextHarness();
    const thread = unique();
    try {
      await withUserContext(h.pool, user, (c) =>
        state(c, thread, { agent: null, summary: 'recap', until: at(1) }),
      );
      const req = { userId: user, agentId: agent, threadId: thread };
      const res = await h.client.buildContext(req);
      expect(res.turns).toMatchObject([
        {
          ...{ role: 'user', text: summary('recap'), createdAt: at(1).toISOString() },
          ...{ taint: ['web'], taintComplete: false },
        },
      ]);
    } finally {
      await withUserContext(h.pool, user, async (c) => {
        await c.query('SET LOCAL ROLE runtime_owner');
        await c.query('DELETE FROM runtime.thread_state WHERE thread_id = $1', [thread]);
      });
      await h.close();
    }
  });
});
