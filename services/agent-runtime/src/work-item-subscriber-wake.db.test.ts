import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { monotonicFactory } from 'ulid';
import type { GuardClient } from './agent-message-guard.js';
import { EVENT_ABANDONED_ALERT } from './guard-error.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { handlePauseResumed } from './room-pause-resume.js';
import { scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';
import { checkWorkItemWakeBudget } from './work-item-budget.js';
import { createWorkItemSubscriber, handleWorkItemTransition } from './work-item-subscriber.js';
import type { WorkItemWakeBudget } from './work-item-subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();
const ONE_PER_RECIPIENT = { maxWakesPerItem: 12, maxWakesPerRecipient: 1, wakeWindowHours: 24 };

const outcome = (o: Outcome): ActionOutcome =>
  ({ outcome: o, approvalId: '', reason: '', result: new Uint8Array() }) as ActionOutcome;

/** The real counting budget (work-item-budget.ts) as the subscriber's budget; no notice here. */
const countingBudget: WorkItemWakeBudget = async (c, request) =>
  (await checkWorkItemWakeBudget(c, request, ONE_PER_RECIPIENT)).allowed ? 'allowed' : 'dropped';

describe.skipIf(!DATABASE_URL)('work-item wake subscriber: threads, budget lock, abandon', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  let userId = '';
  let [alice, bob, carol] = ['', '', ''];
  let itemId = '';
  const cursors: string[] = [];

  /** A work item owned by alice with bob as assigner (so bob is woken for it). */
  const insertItem = (id: string, originThread?: string) =>
    withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, assigner_agent_id, origin_thread_id)
         VALUES ($1, $2, 'Item', 'waiting', $3, $4, $5)`,
        [id, userId, alice, bob, originThread ?? null],
      ),
    );

  beforeEach(async () => {
    userId = ulid();
    [alice, bob, carol] = [ulid(), ulid(), ulid()];
    itemId = ulid();
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `wsw-${userId}`,
      ]);
      for (const id of [alice, bob, carol]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
    await insertItem(itemId);
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const name of cursors) {
      await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [name]);
    }
    await runtime.end();
    await admin.end();
  });

  async function appendTransition(over: Record<string, unknown> = {}): Promise<string> {
    const id = ulid();
    const actorTaskId = ulid();
    await withUserContext(admin, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, user_id, mode, delegation_depth, definition_version, requested_by)
         VALUES ($1, $2, 'g', 'running', $3, 'normal', 0, 3, 'user')`,
        [actorTaskId, alice, userId],
      );
      const payload = {
        ...{ itemId, userId, rev: 2, from: 'open', to: 'waiting', actorAgentId: alice },
        ...{ actorTaskId, recipientAgentIds: [bob], refChanged: false, taint: [] },
        ...over,
      };
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'work_item.transitioned', $2, now(), $3, 'agent-runtime', 'system')`,
        [id, JSON.stringify(payload), userId],
      );
    });
    return id;
  }

  const tasksOf = (eventId: string): Promise<{ owner_agent_id: string }[]> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ owner_agent_id: string }>(
        'SELECT owner_agent_id FROM runtime.task WHERE source_event_id = $1',
        [eventId],
      );
      return r.rows;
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

  /** The runtime-sourced facts on the item: the claim and the agent that was not woken. */
  const factsOf = (): Promise<{ claim: string; agent: string }[]> =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query(
        `SELECT claim, observer_agent_id AS agent FROM runtime.work_item_fact
          WHERE item_id = $1 AND source = 'runtime' ORDER BY claim`,
        [itemId],
      );
      return r.rows;
    });

  const allowAll: GuardClient = { proposeAction: () => Promise.resolve(outcome(Outcome.ALLOW)) };

  function deps(over: { guard?: GuardClient; wakeRetry?: { maxAttempts: number } } = {}) {
    const inputs: ChannelTaskInput[] = [];
    const start = vi.fn((_name: string, o: { args: [ChannelTaskInput] }) => {
      inputs.push(o.args[0]);
      return Promise.resolve({});
    });
    const alerts = { record: vi.fn() };
    const name = `wsw-${ulid()}`;
    cursors.push(name);
    const base = {
      pool: scopePoolToTenant(runtime, userId),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: scopeAgentsToTenant(userId, {
        getAgent: (r: { agentId: string }) =>
          Promise.resolve(
            r.agentId === carol
              ? { id: r.agentId, handle: 'carol' }
              : { id: r.agentId, definitionVersion: '4', handle: 'alice' },
          ),
        resolveHandle: vi.fn(),
        getDefaultAgent: vi.fn(),
      }),
      temporal: { workflow: { start } },
      logger: createLogger('test', 'silent'),
      guard: over.guard ?? allowAll,
      alerts,
      ...(over.wakeRetry === undefined
        ? {}
        : { wakeRetry: { ...over.wakeRetry, maxAgeMs: 3_600_000 } }),
      cursorName: name,
    };
    return { base, inputs, alerts };
  }

  describe('the thread of a room-origin wake (M1)', () => {
    async function room(members: string[], archived = false): Promise<string> {
      const id = ulid();
      await withUserContext(admin, userId, async (c) => {
        await c.query(
          'INSERT INTO runtime.room (id, user_id, title, archived_at) VALUES ($1, $2, $3, $4)',
          [id, userId, 'Room', archived ? new Date() : null],
        );
        for (const agent of members) {
          await c.query(
            'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)',
            [id, userId, agent],
          );
        }
      });
      return id;
    }

    async function wakeIn(origin: string): Promise<ChannelTaskInput | undefined> {
      const eventId = await appendTransition({ threadId: origin });
      const d = deps();
      const sub = createWorkItemSubscriber({ ...d.base, budget: () => Promise.resolve('allowed') });
      await sub.drain();
      expect(await tasksOf(eventId), 'bob was woken').toHaveLength(1);
      return d.inputs[0];
    }

    it('keeps the origin room when the recipient is a member of it', async () => {
      const origin = await room([alice, bob]);
      const input = await wakeIn(origin);
      expect(input?.threadId).toBe(origin);
      expect(input?.userText).not.toContain('created in another conversation');
    });

    it('uses a fresh thread and the origin line for a recipient that is no member', async () => {
      const origin = await room([alice]);
      const input = await wakeIn(origin);
      expect(input?.threadId).not.toBe(origin);
      expect(input?.userText).toContain(`created in another conversation (thread ${origin})`);
    });

    it('holds a wake into a paused room before the budget and the Guard; the resume asks them', async () => {
      const origin = await room([alice, bob]);
      const [pause, resume] = [ulid(), ulid()];
      const userEvent = (id: string, type: string, payload: object) =>
        withUserContext(admin, userId, (c) =>
          c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
             VALUES ($1, NULL, NULL, $2, $3, now(), $4, 'platform-api', 'user')`,
            [id, type, JSON.stringify(payload), userId],
          ),
        );
      const scope = { roomId: origin, threadId: origin };
      await userEvent(pause, 'room.paused', { ...scope, correlationId: pause, source: 'user' });
      const eventId = await appendTransition({ threadId: origin });
      const proposeAction = vi.fn(allowAll.proposeAction);
      const budget = vi.fn<WorkItemWakeBudget>(() => Promise.resolve('allowed'));
      const d = deps({ guard: { proposeAction } });
      await createWorkItemSubscriber({ ...d.base, budget }).drain();
      expect([proposeAction.mock.calls.length, budget.mock.calls.length]).toEqual([0, 0]);
      expect(await tasksOf(eventId)).toEqual([]);
      const resumed = { ...scope, correlationId: pause, resumedAgentIds: [], skippedAgentIds: [] };
      await userEvent(resume, 'room.pause_resumed', resumed);
      const row = { id: resume, user_id: userId, payload: resumed };
      await handlePauseResumed({ ...d.base, newId: ulid }, row);
      expect(await tasksOf(eventId)).toEqual([{ owner_agent_id: bob }]);
      expect(proposeAction).toHaveBeenCalledTimes(1);
    });

    it('uses a fresh thread and the origin line when the origin room is archived', async () => {
      const origin = await room([alice, bob], true);
      const input = await wakeIn(origin);
      expect(input?.threadId).not.toBe(origin);
      expect(input?.userText).toContain(`created in another conversation (thread ${origin})`);
    });
  });

  describe('the budget and the task insert share one transaction (L1)', () => {
    it('holds the recipient cap when two events wake one agent for two items at once', async () => {
      const second = ulid();
      await insertItem(second);
      const a = await appendTransition();
      const b = await appendTransition({ itemId: second });
      // Both events pass the early check and wait at the Guard before either inserts a task: only
      // the check on the insert's own transaction can then keep the cap at one.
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
      const routing = { ...deps({ guard }).base, newId: ulid, budget: countingBudget };
      const rows = await withUserContext(admin, userId, async (c) => {
        const r = await c.query<{ id: string; user_id: string; payload: unknown }>(
          'SELECT id, user_id, payload FROM event_log.event WHERE id = ANY($1)',
          [[a, b]],
        );
        return r.rows;
      });
      await Promise.all(rows.map((row) => handleWorkItemTransition(routing, row)));
      expect([...(await tasksOf(a)), ...(await tasksOf(b))]).toHaveLength(1);
    });

    it('creates no task when the check on the insert refuses, after the early check passed', async () => {
      const eventId = await appendTransition();
      const calls: number[] = [];
      const budget: WorkItemWakeBudget = () => {
        calls.push(calls.length);
        return Promise.resolve(calls.length === 1 ? 'allowed' : 'dropped');
      };
      const sub = createWorkItemSubscriber({ ...deps().base, budget });
      await sub.drain();
      expect(calls).toHaveLength(2);
      expect(await tasksOf(eventId)).toEqual([]);
    });
  });

  describe('a bad event does not stall the subscriber (L3)', () => {
    const unavailable = () => new ConnectError('down', Code.Unavailable);

    it('abandons an event whose Guard call keeps failing, notes it, and wakes the next one', async () => {
      const bad = await appendTransition();
      const good = await appendTransition({ rev: 3, recipientAgentIds: [bob] });
      let calls = 0;
      // The first event's Guard call always fails; the second event's succeeds.
      const guard: GuardClient = {
        proposeAction: () => {
          calls += 1;
          return calls <= 2
            ? Promise.reject(unavailable())
            : Promise.resolve(outcome(Outcome.ALLOW));
        },
      };
      const d = deps({ guard, wakeRetry: { maxAttempts: 2 } });
      const sub = createWorkItemSubscriber({ ...d.base, budget: () => Promise.resolve('allowed') });
      await sub.drain();
      await sub.drain();
      await sub.stop();
      expect(d.alerts.record).toHaveBeenCalledWith(
        EVENT_ABANDONED_ALERT,
        expect.objectContaining({ eventId: bad, userId }),
      );
      expect(await tasksOf(bad)).toEqual([]);
      const [note, ...rest] = await droppedOf(bad);
      expect(rest).toEqual([]);
      expect(note).toMatchObject({ reason: 'guard_unavailable', workItemId: itemId });
      expect((await factsOf()).map((f) => f.claim)).toContain(
        'runtime: not woken for rev 2: the Guard was unavailable',
      );
      expect(await tasksOf(good)).toHaveLength(1);
    });

    it('notes a recipient with no active version and still wakes the others', async () => {
      const eventId = await appendTransition({ recipientAgentIds: [carol, bob] });
      await withUserContext(admin, userId, (c) =>
        c.query(
          'INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, via) VALUES ($1, $2, $3, $4)',
          [itemId, userId, carol, 'handoff'],
        ),
      );
      const d = deps();
      const sub = createWorkItemSubscriber({ ...d.base, budget: () => Promise.resolve('allowed') });
      await sub.drain();
      await sub.stop();
      const tasks = await tasksOf(eventId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ owner_agent_id: bob });
      const [note, ...rest] = await droppedOf(eventId);
      expect(rest).toEqual([]);
      expect(note).toMatchObject({
        reason: 'no_active_version',
        recipientAgentId: carol,
        workItemId: itemId,
      });
      expect(await factsOf()).toEqual([
        { claim: 'runtime: not woken for rev 2: it has no active definition', agent: carol },
      ]);
      expect(d.alerts.record).not.toHaveBeenCalledWith(EVENT_ABANDONED_ALERT, expect.anything());
    });

    it('notes a Guard DENY and leaves the fact for the recipient that was not woken', async () => {
      const eventId = await appendTransition();
      const deny: GuardClient = {
        proposeAction: () => Promise.resolve(outcome(Outcome.DENY)),
      };
      const sub = createWorkItemSubscriber({
        ...deps({ guard: deny }).base,
        budget: () => Promise.resolve('allowed'),
      });
      await sub.drain();
      await sub.stop();
      expect(await tasksOf(eventId)).toEqual([]);
      const [note, ...rest] = await droppedOf(eventId);
      expect(rest).toHaveLength(0);
      expect(note).toMatchObject({ reason: 'guard_denied', recipientAgentId: bob });
      expect(await factsOf()).toEqual([
        { claim: 'runtime: not woken for rev 2: the Guard denied the wake', agent: bob },
      ]);
    });
  });

  describe('the Guard text and a retry', () => {
    it('keeps the request id and the text hash when the item moves between two attempts', async () => {
      const eventId = await appendTransition();
      const seen: { requestId: string; args: string }[] = [];
      let first = true;
      const guard: GuardClient = {
        proposeAction: async (p) => {
          seen.push({ requestId: p.requestId, args: Buffer.from(p.arguments).toString() });
          if (!first) return outcome(Outcome.ALLOW);
          first = false;
          // The item moves on after the first attempt read it: the snapshot revision changes.
          await admin.query('UPDATE runtime.work_item SET rev = rev + 5 WHERE id = $1', [itemId]);
          throw unavailableError();
        },
      };
      const d = deps({ guard });
      const sub = createWorkItemSubscriber({ ...d.base, budget: () => Promise.resolve('allowed') });
      await sub.drain();
      await sub.drain();
      await sub.stop();
      expect(await tasksOf(eventId)).toHaveLength(1);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(seen[0]);
    });
  });
});

function unavailableError(): ConnectError {
  return new ConnectError('down', Code.Unavailable);
}
