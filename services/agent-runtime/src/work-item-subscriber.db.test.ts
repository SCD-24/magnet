/* eslint-disable max-lines -- one fixture (tenant, agents, items, harness) serves every case of this suite */
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { CURSOR_LOOKBACK_MS, withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { monotonicFactory, ulid as ulidAt } from 'ulid';
import type { GuardClient } from './agent-message-guard.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';
import { createWorkItemWakeBudget, createWorkItemWakeSubscriber } from './work-item-wake-budget.js';
import { createWorkItemSubscriber, handleWorkItemTransition } from './work-item-subscriber.js';
import type { WorkItemBudgetVerdict } from './work-item-subscriber.js';
import type { WorkItemWakeLimits } from '@magnet/runtime-contracts';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();
const SECRET_TITLE = 'Ship the fix <b>now</b>';

interface TaskRow {
  owner_agent_id: string;
  goal: string;
  requested_by: string;
  hop: number;
  correlation_id: string | null;
  work_item_id: string | null;
  work_item_rev: number | null;
  inherited_taint: string[];
  status: string;
}

const outcome = (o: Outcome, approvalId = ''): ActionOutcome =>
  ({ outcome: o, approvalId, reason: '', result: new Uint8Array() }) as ActionOutcome;

describe.skipIf(!DATABASE_URL)('work-item wake subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  let userId = '';
  let [alice, bob, outsider] = ['', '', ''];
  let itemId = '';
  let originThread = '';
  const cursors: string[] = [];

  beforeEach(async () => {
    userId = ulid();
    [alice, bob, outsider] = [ulid(), ulid(), ulid()];
    itemId = ulid();
    originThread = ulid();
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `wis-${userId}`,
      ]);
      for (const id of [alice, bob, outsider]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
      await c.query(
        `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, assigner_agent_id, origin_thread_id)
         VALUES ($1, $2, $3, 'waiting', $4, $5, $6)`,
        [itemId, userId, SECRET_TITLE, alice, bob, originThread],
      );
      await c.query(
        'UPDATE runtime.work_item SET waiting_on_agent_id = $2, rev = 2 WHERE id = $1',
        [itemId, bob],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const name of cursors) {
      await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [name]);
    }
    await runtime.end();
    await admin.end();
  });

  async function actorTask(agent: string): Promise<string> {
    const id = ulid();
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, user_id, mode, delegation_depth, definition_version, requested_by)
         VALUES ($1, $2, 'g', 'running', $3, 'normal', 0, 3, 'user')`,
        [id, agent, userId],
      ),
    );
    return id;
  }

  async function appendTransition(
    over: Record<string, unknown> = {},
    id: string = ulid(),
    from: { source: string; trust: string } = { source: 'agent-runtime', trust: 'system' },
  ): Promise<string> {
    const payload = {
      ...{ itemId, userId, rev: 2, from: 'open', to: 'waiting', actorAgentId: alice },
      ...{ actorTaskId: await actorTask(alice), recipientAgentIds: [bob], refChanged: false },
      ...{ taint: [], threadId: originThread },
      ...over,
    };
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'work_item.transitioned', $2, now(), $3, $4, $5)`,
        [id, JSON.stringify(payload), userId, from.source, from.trust],
      ),
    );
    return id;
  }

  const tasksOf = (eventId: string): Promise<TaskRow[]> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<TaskRow>(
        `SELECT owner_agent_id, goal, requested_by, hop, correlation_id, work_item_id, work_item_rev,
                inherited_taint, status FROM runtime.task WHERE source_event_id = $1`,
        [eventId],
      );
      return r.rows;
    });

  const complete = (eventId: string): Promise<unknown> =>
    withUserContext(admin, userId, (c) =>
      c.query(`UPDATE runtime.task SET status = 'completed' WHERE source_event_id = $1`, [eventId]),
    );

  const eventRow = (id: string) =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query<{ id: string; user_id: string; payload: unknown }>(
        'SELECT id, user_id, payload FROM event_log.event WHERE id = $1',
        [id],
      );
      return r.rows[0] as { id: string; user_id: string; payload: unknown };
    });

  const droppedOf = (eventId: string): Promise<Record<string, unknown>[]> =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM event_log.event
          WHERE type = 'agent.message.dropped' AND user_id = $1 AND payload->>'messageId' = $2`,
        [userId, eventId],
      );
      return r.rows.map((row) => row.payload);
    });

  const factsOf = (): Promise<
    { claim: string; source: string; observer_agent_id: string; tainted: boolean }[]
  > =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query(
        `SELECT claim, source, observer_agent_id, tainted FROM runtime.work_item_fact
          WHERE item_id = $1 ORDER BY claim`,
        [itemId],
      );
      return r.rows;
    });

  const itemVersion = (): Promise<{ rev: number; updated_at: Date; tainted: boolean }> =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query(
        'SELECT rev, updated_at, tainted FROM runtime.work_item WHERE id = $1',
        [itemId],
      );
      return r.rows[0];
    });

  function harness(
    over: {
      guard?: GuardClient;
      budget?: () => WorkItemBudgetVerdict;
      limits?: WorkItemWakeLimits;
      handleOf?: (agentId: string) => string | undefined;
      toolsOf?: (agentId: string) => string[] | undefined;
    } = {},
  ) {
    const inputs: ChannelTaskInput[] = [];
    const proposals: { taint: string[]; destination: string; taskId: string }[] = [];
    const guard: GuardClient = over.guard ?? {
      proposeAction: (p) => {
        proposals.push({ taint: [...p.taint], destination: p.destination, taskId: p.taskId });
        return Promise.resolve(outcome(Outcome.ALLOW));
      },
    };
    const start = vi.fn((_name: string, o: { args: [ChannelTaskInput] }) => {
      inputs.push(o.args[0]);
      return Promise.resolve({});
    });
    const budget = vi.fn(() => Promise.resolve((over.budget ?? (() => 'allowed'))()));
    const handleOf = over.handleOf ?? (() => 'alice');
    const toolsOf = over.toolsOf ?? (() => undefined);
    const name = `wis-${ulid()}`;
    cursors.push(name);
    const deps = {
      pool: scopePoolToTenant(runtime, userId),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: scopeAgentsToTenant(userId, {
        getAgent: (r: { agentId: string }) =>
          Promise.resolve({
            id: r.agentId,
            definitionVersion: '4',
            ...(handleOf(r.agentId) === undefined ? {} : { handle: handleOf(r.agentId) }),
            ...(toolsOf(r.agentId) === undefined
              ? {}
              : { tools: (toolsOf(r.agentId) ?? []).map((toolId) => ({ toolId })) }),
          }),
        resolveHandle: vi.fn(),
        getDefaultAgent: vi.fn(),
      }),
      temporal: { workflow: { start } },
      logger: createLogger('test', 'silent'),
      guard,
      cursorName: name,
    };
    const sub =
      over.limits === undefined
        ? createWorkItemSubscriber({ ...deps, budget })
        : createWorkItemWakeSubscriber({ ...deps, workItemWakeLimits: over.limits });
    return { sub, inputs, proposals, budget, deps };
  }

  it(
    'work_item_wake_keeps_requested_by_agent: the wake task is untrusted, hop 0, no correlation',
    async () => {
      const eventId = await appendTransition();
      const h = harness();
      await h.sub.drain();
      const [task, ...rest] = await tasksOf(eventId);
      expect(rest).toEqual([]);
      expect(task).toMatchObject({
        owner_agent_id: bob,
        requested_by: `agent:${alice}`,
        hop: 0,
        correlation_id: null,
        work_item_id: itemId,
        work_item_rev: 2,
      });
      expect(JSON.stringify(task)).not.toContain('Ship the fix');
      expect(h.proposals).toHaveLength(1);
      expect(h.proposals[0]?.destination).toBe(`agent:${bob}`);
      const [input] = h.inputs;
      expect(input?.userText).toContain('&lt;b&gt;now&lt;/b&gt;');
      expect(input?.userText).toContain('Your role on it: assigner.');
      expect(input?.userText).toMatch(/\nowner: @alice\n/);
      expect(input?.userText).not.toContain(`owner: ${alice}`);
      expect(input?.taint).toBeUndefined();
      expect(input?.threadId).not.toBe(originThread);
    },
    TIMEOUT_MS,
  );

  it(
    'shows the raw id in the state block for an agent the directory does not know',
    async () => {
      const eventId = await appendTransition();
      const h = harness({ handleOf: (id) => (id === alice ? undefined : 'carol') });
      await h.sub.drain();
      expect(await tasksOf(eventId)).toHaveLength(1);
      const text = h.inputs[0]?.userText ?? '';
      expect(text).toContain(`\nowner: ${alice}\n`);
      expect(text).toContain('\nassigner: @carol\n');
      expect(text).toContain('by @' + alice + '.');
    },
    TIMEOUT_MS,
  );

  it(
    'a replay of the event makes no second task and no second Guard call',
    async () => {
      const eventId = await appendTransition();
      const h = harness();
      await h.sub.drain();
      await h.sub.drain();
      expect(await tasksOf(eventId)).toHaveLength(1);
      expect(h.proposals).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'passes the acting round taint to the Guard and the task keeps it',
    async () => {
      const eventId = await appendTransition({ taint: ['web'] });
      const h = harness();
      await h.sub.drain();
      expect(h.proposals[0]?.taint).toEqual(['web']);
      expect((await tasksOf(eventId))[0]?.inherited_taint).toContain('web');
      expect(h.inputs[0]?.taint).toEqual(['web']);
      expect(h.inputs[0]?.userText).toContain('Your task is tainted');
    },
    TIMEOUT_MS,
  );

  it(
    'a Guard ASK holds the wake: no task, a taint_held record naming the thread',
    async () => {
      const eventId = await appendTransition({ taint: ['web'] });
      const guard: GuardClient = {
        proposeAction: () => Promise.resolve(outcome(Outcome.ASK, ulid())),
      };
      await harness({ guard }).sub.drain();
      expect(await tasksOf(eventId)).toEqual([]);
      const [held, ...rest] = await droppedOf(eventId);
      expect(rest).toEqual([]);
      expect(held).toMatchObject({
        reason: 'taint_held',
        recipientAgentId: bob,
        senderAgentId: alice,
        threadId: originThread,
        workItemId: itemId,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'skips an event whose from or to is not a state, and one with an unknown key',
    async () => {
      const bad = await appendTransition({ to: 'archived' });
      const extra = await appendTransition({ title: 'injected' });
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(bad)).toEqual([]);
      expect(await tasksOf(extra)).toEqual([]);
      expect(h.proposals).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'never wakes the actor, and skips an agent that is no party to the item',
    async () => {
      const self = await appendTransition({ recipientAgentIds: [alice] });
      const stranger = await appendTransition({ recipientAgentIds: [outsider] });
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(self)).toEqual([]);
      expect(await tasksOf(stranger)).toEqual([]);
      expect(h.proposals).toEqual([]);
    },
    TIMEOUT_MS,
  );

  describe('a recipient whose active definition has no work_item tool', () => {
    const without = (id: string): string[] | undefined => (id === bob ? ['memory'] : ['work_item']);

    it(
      'is not woken or asked about, and the note names the item (recipient_opted_out)',
      async () => {
        const eventId = await appendTransition();
        const h = harness({ toolsOf: without });
        await h.sub.drain();
        expect(await tasksOf(eventId)).toEqual([]);
        expect(h.proposals).toEqual([]);
        expect(h.budget).not.toHaveBeenCalled();
        const [note, ...rest] = await droppedOf(eventId);
        expect(rest).toEqual([]);
        expect(note).toMatchObject({
          reason: 'recipient_opted_out',
          recipientAgentId: bob,
          workItemId: itemId,
          senderAgentId: alice,
        });
        expect(JSON.stringify(note)).not.toContain('memory');
      },
      TIMEOUT_MS,
    );

    it(
      'leaves a runtime fact on the item with a fixed text, once, and moves nothing',
      async () => {
        const eventId = await appendTransition();
        const before = await itemVersion();
        const h = harness({ toolsOf: without });
        await h.sub.drain();
        expect(await factsOf()).toEqual([
          {
            claim: 'runtime: not woken for rev 2: it does not have the work_item tool',
            source: 'runtime',
            observer_agent_id: bob,
            tainted: false,
          },
        ]);
        expect(await itemVersion()).toEqual(before);
        await handleWorkItemTransition(
          { ...h.deps, newId: ulid, budget: h.budget },
          await eventRow(eventId),
        );
        expect(await factsOf()).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    it(
      'keeps the state the actor set and records the note once on a replay',
      async () => {
        const eventId = await appendTransition();
        const h = harness({ toolsOf: without });
        await h.sub.drain();
        await handleWorkItemTransition(
          { ...h.deps, newId: ulid, budget: h.budget },
          await eventRow(eventId),
        );
        expect(await droppedOf(eventId)).toHaveLength(1);
        const item = await withUserContext(admin, userId, (c) =>
          c.query<{ state: string }>('SELECT state FROM runtime.work_item WHERE id = $1', [itemId]),
        );
        expect(item.rows[0]?.state).toBe('waiting');
      },
      TIMEOUT_MS,
    );

    it(
      'skips only that recipient: another one with the tool is woken',
      async () => {
        await withUserContext(admin, userId, (c) =>
          c.query(
            'INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, via) VALUES ($1, $2, $3, $4)',
            [itemId, userId, outsider, 'handoff'],
          ),
        );
        const eventId = await appendTransition({ recipientAgentIds: [bob, outsider] });
        const h = harness({ toolsOf: without });
        await h.sub.drain();
        expect((await tasksOf(eventId)).map((t) => t.owner_agent_id)).toEqual([outsider]);
        const [note, ...rest] = await droppedOf(eventId);
        expect(rest).toEqual([]);
        expect(note).toMatchObject({ reason: 'recipient_opted_out', recipientAgentId: bob });
      },
      TIMEOUT_MS,
    );

    it(
      'is woken again once the tool is back, and an empty tool list counts as opted out',
      async () => {
        let tools: string[] = [];
        const first = await appendTransition();
        const h = harness({ toolsOf: () => tools });
        await h.sub.drain();
        expect(await tasksOf(first)).toEqual([]);
        tools = ['work_item'];
        const second = await appendTransition({ rev: 3 });
        await h.sub.drain();
        expect(await tasksOf(second)).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    it(
      'is reported as opted out, not as coalesced, when it also has an unfinished wake for the item',
      async () => {
        let tools = ['work_item'];
        const first = await appendTransition();
        const h = harness({ toolsOf: () => tools });
        await h.sub.drain();
        expect(await tasksOf(first)).toHaveLength(1);
        tools = ['memory'];
        const second = await appendTransition({ rev: 3 });
        await h.sub.drain();
        expect(await tasksOf(second)).toEqual([]);
        const [note, ...rest] = await droppedOf(second);
        expect(rest).toEqual([]);
        expect(note).toMatchObject({ reason: 'recipient_opted_out', recipientAgentId: bob });
      },
      TIMEOUT_MS,
    );

    it(
      'is woken when the registry reports no tools at all (not an opt-out)',
      async () => {
        const eventId = await appendTransition();
        const h = harness();
        await h.sub.drain();
        expect(await tasksOf(eventId)).toHaveLength(1);
        expect(await droppedOf(eventId)).toEqual([]);
      },
      TIMEOUT_MS,
    );
  });

  it(
    'a second transition while the recipient still has an unfinished wake for the item is coalesced',
    async () => {
      const first = await appendTransition();
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(1);
      const second = await appendTransition({ rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(second)).toEqual([]);
      const [note, ...rest] = await droppedOf(second);
      expect(rest).toEqual([]);
      expect(note).toMatchObject({
        reason: 'wake_coalesced',
        recipientAgentId: bob,
        workItemId: itemId,
        senderAgentId: alice,
      });
      expect(await droppedOf(first)).toEqual([]);
      await handleWorkItemTransition(
        { ...h.deps, newId: ulid, budget: h.budget },
        await eventRow(second),
      );
      expect(await droppedOf(second)).toHaveLength(1);
      await complete(first);
      const third = await appendTransition({ rev: 4 });
      await h.sub.drain();
      expect(await tasksOf(third)).toHaveLength(1);
      expect(h.inputs.at(-1)?.threadId).toBe(h.inputs[0]?.threadId);
    },
    TIMEOUT_MS,
  );

  it(
    'does not reuse a user 1:1 task stamped with work_item_id, but reuses a prior work-item wake thread',
    async () => {
      const userEventId = ulid();
      const userTaskId = ulid();
      await withUserContext(admin, userId, async (c) => {
        await c.query(
          `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'platform-api', 'user')`,
          [userEventId, JSON.stringify({ threadId: originThread, text: 'hi' }), userId],
        );
        await c.query(
          `INSERT INTO runtime.task (id, owner_agent_id, goal, status, user_id, mode, delegation_depth, source_event_id, requested_by, work_item_id, work_item_rev)
           VALUES ($1, $2, 'g', 'done', $3, 'normal', 0, $4, 'user', $5, 1)`,
          [userTaskId, bob, userId, userEventId, itemId],
        );
        await c.query(
          `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
          [
            ulid(),
            userTaskId,
            JSON.stringify({ taskId: userTaskId, ownerAgentId: bob, threadId: originThread }),
            userId,
          ],
        );
      });
      const first = await appendTransition();
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(1);
      const wakeThread = h.inputs[0]?.threadId;
      expect(wakeThread).toBeDefined();
      expect(wakeThread).not.toBe(originThread);
      await complete(first);
      const second = await appendTransition({ rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(second)).toHaveLength(1);
      expect(h.inputs[1]?.threadId).toBe(wakeThread);
    },
    TIMEOUT_MS,
  );

  it(
    'gives a fresh thread to a wake after the room of the prior wake thread was purged',
    async () => {
      const room = ulid();
      await withUserContext(admin, userId, async (c) => {
        await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
          room,
          userId,
          'Room',
        ]);
        for (const agent of [alice, bob]) {
          await c.query(
            'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)',
            [room, userId, agent],
          );
        }
      });
      const first = await appendTransition({ threadId: room });
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(1);
      expect(h.inputs[0]?.threadId).toBe(room);
      await complete(first);
      await withUserContext(admin, userId, async (c) => {
        await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [room]);
        const res = await c.query<{ r: string }>('SELECT runtime.purge_room($1, $2) AS r', [
          room,
          ulid(),
        ]);
        expect(res.rows[0]?.r).toBe('deleted');
      });
      const second = await appendTransition({ rev: 3, threadId: room });
      await h.sub.drain();
      expect(await tasksOf(second)).toHaveLength(1);
      const reused = h.inputs[1]?.threadId;
      expect(reused).toBeDefined();
      expect(reused).not.toBe(room);
      expect(h.inputs[1]?.userText).toContain(`created in another conversation (thread ${room})`);
      await complete(second);
      const third = await appendTransition({ rev: 4, threadId: room });
      await h.sub.drain();
      expect(await tasksOf(third)).toHaveLength(1);
      expect(h.inputs[2]?.threadId).toBe(reused);
    },
    TIMEOUT_MS,
  );

  it(
    'queues a follow-up wake when a transition arrives while the existing wake is already running',
    async () => {
      const first = await appendTransition();
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(1);
      await withUserContext(admin, userId, (c) =>
        c.query(`UPDATE runtime.task SET status = 'running' WHERE source_event_id = $1`, [first]),
      );
      const second = await appendTransition({ rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(second)).toHaveLength(1);
      const third = await appendTransition({ rev: 4 });
      await h.sub.drain();
      expect(await tasksOf(third)).toEqual([]);
      expect((await droppedOf(third))[0]).toMatchObject({ reason: 'wake_coalesced' });
    },
    TIMEOUT_MS,
  );

  it(
    'a missed wake leaves a runtime fact on the item with a fixed text, once, and moves nothing',
    async () => {
      const first = await appendTransition();
      const h = harness();
      await h.sub.drain();
      const before = await itemVersion();
      const second = await appendTransition({ rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(second)).toEqual([]);
      expect(await factsOf()).toEqual([
        {
          claim: 'runtime: not woken for rev 3: it already has an open wake for this item',
          source: 'runtime',
          observer_agent_id: bob,
          tainted: false,
        },
      ]);
      expect(await itemVersion()).toEqual(before);
      await handleWorkItemTransition(
        { ...h.deps, newId: ulid, budget: h.budget },
        await eventRow(second),
      );
      expect(await factsOf()).toHaveLength(1);
      expect(await droppedOf(first)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'a held (Guard ASK) wake leaves a runtime fact whose text carries no item text',
    async () => {
      const asked = await appendTransition({ taint: ['web'] });
      const guard: GuardClient = {
        proposeAction: () => Promise.resolve(outcome(Outcome.ASK, ulid())),
      };
      await harness({ guard }).sub.drain();
      expect(await tasksOf(asked)).toEqual([]);
      const claims = (await factsOf()).map((f) => f.claim);
      expect(claims).toEqual([
        "runtime: not woken for rev 2: the wake is held for the owner's approval",
      ]);
      expect(claims.join(' ')).not.toContain(SECRET_TITLE);
    },
    TIMEOUT_MS,
  );

  it(
    'a budget refusal leaves its own runtime fact for the revision',
    async () => {
      await appendTransition({ rev: 4 });
      await harness({ budget: () => 'dropped' }).sub.drain();
      expect((await factsOf()).map((f) => f.claim)).toEqual([
        'runtime: not woken for rev 4: the wake limit for this item or agent is reached',
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'work_item_runtime_fact refuses an unknown code, ignores another tenant, a missing item and an agent that is no party, and is closed to the worker',
    async () => {
      const call = (item: string, code: string, rev = 2) =>
        withUserContext(runtime, userId, (c) =>
          c.query('SELECT runtime.work_item_runtime_fact($1, $2, $3, $4) AS ok', [
            item,
            bob,
            code,
            rev,
          ]),
        );
      await expect(call(itemId, 'free text')).rejects.toThrow('work_item_invalid');
      await expect(call(itemId, 'wake_coalesced', 0)).rejects.toThrow('work_item_invalid');
      expect((await call(ulid(), 'wake_coalesced')).rows).toEqual([{ ok: false }]);
      const stranger = ulid();
      await withUserContext(admin, stranger, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          stranger,
          'wis-' + stranger,
        ]),
      );
      const outside = await withUserContext(runtime, stranger, (c) =>
        c.query('SELECT runtime.work_item_runtime_fact($1, $2, $3, $4) AS ok', [
          itemId,
          bob,
          'wake_coalesced',
          2,
        ]),
      );
      expect(outside.rows).toEqual([{ ok: false }]);
      expect(await factsOf()).toEqual([]);
      const outsider = ulid();
      await withUserContext(admin, userId, (c) =>
        c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
          outsider,
          userId,
        ]),
      );
      const notParty = await withUserContext(runtime, userId, (c) =>
        c.query('SELECT runtime.work_item_runtime_fact($1, $2, $3, $4) AS ok', [
          itemId,
          outsider,
          'wake_coalesced',
          2,
        ]),
      );
      expect(notParty.rows).toEqual([{ ok: false }]);
      expect(await factsOf()).toEqual([]);
      expect((await call(itemId, 'wake_coalesced')).rows).toEqual([{ ok: true }]);
      expect((await call(itemId, 'wake_coalesced')).rows).toEqual([{ ok: false }]);
      const worker = new pg.Pool({ connectionString: DATABASE_URL });
      worker.on('connect', (c) => void c.query('SET ROLE agent_worker_work_item'));
      try {
        await expect(
          withUserContext(worker, userId, (c) =>
            c.query('SELECT runtime.work_item_runtime_fact($1, $2, $3, $4)', [
              itemId,
              bob,
              'wake_coalesced',
              3,
            ]),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await worker.end();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'a coalesced wake is recorded once per event and recipient: two recipients give two records, a replay adds none',
    async () => {
      const both = { actorAgentId: outsider, recipientAgentIds: [alice, bob] };
      const first = await appendTransition(both);
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(2);
      const second = await appendTransition({ ...both, rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(second)).toEqual([]);
      const recorded = async () =>
        (await droppedOf(second)).map((p) => p['recipientAgentId']).sort();
      expect(await recorded()).toEqual([alice, bob].sort());
      const replay = { ...h.deps, newId: ulid, budget: h.budget };
      await handleWorkItemTransition(replay, await eventRow(second));
      await handleWorkItemTransition(replay, await eventRow(second));
      await h.sub.drain();
      expect(await recorded()).toEqual([alice, bob].sort());
      expect(await droppedOf(first)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'only a transition logged by agent-runtime with system trust wakes anyone: another source or trust is ignored',
    async () => {
      const forged = [
        await appendTransition({}, ulid(), { source: 'platform-api', trust: 'system' }),
        await appendTransition({ rev: 3 }, ulid(), { source: 'agent-runtime', trust: 'untrusted' }),
        await appendTransition({ rev: 4 }, ulid(), { source: 'agent-runtime', trust: 'user' }),
      ];
      const h = harness();
      await h.sub.drain();
      for (const id of forged) expect(await tasksOf(id)).toEqual([]);
      expect(h.proposals).toEqual([]);
      const genuine = await appendTransition({ rev: 5 });
      await h.sub.drain();
      expect(await tasksOf(genuine)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a brand-new cursor starts at now: an event logged before the first start is not woken, one after is',
    async () => {
      const before = await appendTransition({}, ulidAt(Date.now() - 10 * CURSOR_LOOKBACK_MS));
      const h = harness();
      await h.sub.drain();
      expect(await tasksOf(before)).toEqual([]);
      expect(h.proposals).toEqual([]);
      const after = await appendTransition({ rev: 3 });
      await h.sub.drain();
      expect(await tasksOf(after)).toHaveLength(1);
      expect(await tasksOf(before)).toEqual([]);
      expect(h.proposals).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a refused budget wakes nobody and asks no Guard',
    async () => {
      const eventId = await appendTransition();
      const h = harness({ budget: () => 'dropped' });
      await h.sub.drain();
      expect(h.budget).toHaveBeenCalledTimes(1);
      expect(await tasksOf(eventId)).toEqual([]);
      expect(h.proposals).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'four review rounds between two agents are never dropped by the chat hop cap',
    async () => {
      const h = harness();
      const woken: TaskRow[] = [];
      let actor = alice;
      let recipient = bob;
      for (let round = 0; round < 4; round += 1) {
        const eventId = await appendTransition({
          actorAgentId: actor,
          actorTaskId: await actorTask(actor),
          recipientAgentIds: [recipient],
          rev: 10 + round,
        });
        await h.sub.drain();
        const [task] = await tasksOf(eventId);
        expect(task, `round ${String(round)} woke ${recipient}`).toBeDefined();
        woken.push(task as TaskRow);
        await complete(eventId);
        expect(await droppedOf(eventId)).toEqual([]);
        [actor, recipient] = [recipient, actor];
      }
      expect(woken.map((t) => [t.hop, t.correlation_id])).toEqual(Array(4).fill([0, null]));
      expect(woken.every((t) => t.requested_by.startsWith('agent:'))).toBe(true);
    },
    TIMEOUT_MS,
  );

  describe('with the real budget and notice', () => {
    const OWNER_ROOM_LIMITS: WorkItemWakeLimits = {
      maxWakesPerItem: 12,
      maxWakesPerRecipient: 1,
      wakeWindowHours: 24,
    };

    async function otherItem(): Promise<string> {
      const id = ulid();
      await withUserContext(admin, userId, (c) =>
        c.query(
          `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, assigner_agent_id)
           VALUES ($1, $2, 'Other', 'open', $3, $4)`,
          [id, userId, alice, bob],
        ),
      );
      return id;
    }

    const noticesOf = () =>
      withUserContext(admin, userId, async (c) => {
        const r = await c.query(
          `SELECT payload FROM event_log.event WHERE type = 'agent.reply'
             AND payload->>'via' = 'work_item_notice' AND user_id = $1`,
          [userId],
        );
        return r.rows.length;
      });

    it('stops the wake past the recipient cap and writes one notice', async () => {
      const second = await otherItem();
      const first = await appendTransition();
      const refused = await appendTransition({ itemId: second });
      const h = harness({ limits: OWNER_ROOM_LIMITS });
      await h.sub.drain();
      expect(await tasksOf(first)).toHaveLength(1);
      expect(await tasksOf(refused)).toEqual([]);
      expect(await noticesOf()).toBe(1);
    });

    it(
      'holds the recipient cap when two drains wake the same agent for two items at once',
      async () => {
        const second = await otherItem();
        const a = await appendTransition();
        const b = await appendTransition({ itemId: second });
        let arrived = 0;
        let release: () => void = () => {};
        const barrier = new Promise<void>((resolve) => (release = resolve));
        const guard: GuardClient = {
          proposeAction: async () => {
            arrived += 1;
            if (arrived === 2) release();
            await barrier;
            return outcome(Outcome.ALLOW);
          },
        };
        const h = harness({ guard, limits: OWNER_ROOM_LIMITS });
        const rows = await Promise.all([a, b].map(eventRow));
        const routing = {
          ...h.deps,
          newId: ulid,
          budget: createWorkItemWakeBudget({ limits: OWNER_ROOM_LIMITS }),
        };
        await Promise.all(rows.map((row) => handleWorkItemTransition(routing, row)));
        const woken = [...(await tasksOf(a)), ...(await tasksOf(b))];
        expect(woken).toHaveLength(1);
        expect(await noticesOf()).toBe(1);
      },
      TIMEOUT_MS,
    );
  });
});
