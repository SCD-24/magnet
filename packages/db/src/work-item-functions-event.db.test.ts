import { workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  ASSIGNER,
  OWNER,
  PEER,
  USER,
  adminRows,
  callWork,
  createItem,
  expectWorkRefused,
  grantAccess,
  registerAll,
  setItem,
  taskOf,
} from './__fixtures__/work-item-fn.js';

const EVENTS =
  "SELECT payload, source, trust, user_id FROM event_log.event WHERE type = 'work_item.transitioned' ORDER BY id";

describe.skipIf(!dbUrl)('work-item functions: the transition event (0262, integration)', () => {
  /** Runs one state change; returns the event it appended (exactly one). */
  async function transition(
    c: Parameters<typeof createItem>[0],
    setup: string,
    agent: string,
    args: Record<string, unknown>,
    tainted = false,
  ): Promise<Record<string, unknown>> {
    const { id } = await createItem(c);
    await setItem(c, id, setup);
    await grantAccess(c, id, PEER);
    const task = await taskOf(c, agent);
    await callWork(c, 'state', task, { item: id, ...args }, { tainted });
    const events = await adminRows(c, EVENTS);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({ source: 'agent-runtime', trust: 'system', user_id: USER });
    return { ...(event?.['payload'] as Record<string, unknown>), id, task };
  }

  it('appends one strict payload in the same transaction, with the right recipients', async () => {
    const cases: {
      name: string;
      setup: string;
      agent: string;
      args: Record<string, unknown>;
      to: string[];
    }[] = [
      {
        name: 'to waiting',
        setup: '',
        agent: OWNER,
        args: { to: 'waiting', waiting_on: PEER },
        to: [PEER],
      },
      { name: 'to waiting on nobody', setup: '', agent: OWNER, args: { to: 'waiting' }, to: [] },
      {
        name: 'to in_progress by the owner',
        setup: '',
        agent: OWNER,
        args: { to: 'in_progress' },
        to: [],
      },
      {
        name: 'to in_progress by the one waited on',
        setup: `state = 'waiting', waiting_on_agent_id = '${PEER}'`,
        agent: PEER,
        args: { to: 'in_progress' },
        to: [OWNER],
      },
      {
        name: 'to blocked by the owner',
        setup: `assigner_agent_id = '${ASSIGNER}'`,
        agent: OWNER,
        args: { to: 'blocked', waiting_on: PEER },
        to: [ASSIGNER, PEER],
      },
      {
        name: 'to blocked by the assigner',
        setup: `assigner_agent_id = '${ASSIGNER}', state = 'in_progress'`,
        agent: ASSIGNER,
        args: { to: 'blocked', waiting_on: PEER },
        to: [PEER],
      },
      { name: 'to done, no assigner', setup: '', agent: OWNER, args: { to: 'done' }, to: [] },
      {
        name: 'to done by the assigner',
        setup: `assigner_agent_id = '${ASSIGNER}', state = 'waiting', waiting_on_agent_id = '${ASSIGNER}'`,
        agent: ASSIGNER,
        args: { to: 'done' },
        to: [OWNER],
      },
    ];
    for (const t of cases) {
      await planTx(async (c) => {
        await registerAll(c);
        const first = t.setup === '' ? 'state = state' : t.setup;
        const ev = await transition(c, first, t.agent, t.args);
        const payload = Object.fromEntries(
          Object.entries(ev).filter(([key]) => key !== 'id' && key !== 'task'),
        );
        expect(workItemTransitionedPayloadSchema.parse(payload), t.name).toMatchObject({
          recipientAgentIds: t.to,
        });
        expect(ev['recipientAgentIds'], t.name).toEqual(t.to);
        expect(ev['recipientAgentIds'] as string[], t.name).not.toContain(t.agent);
        expect(Object.keys(ev).sort(), t.name).toEqual(
          [
            'actorAgentId',
            'actorTaskId',
            'from',
            'id',
            'itemId',
            'recipientAgentIds',
            'refChanged',
            'rev',
            'task',
            'taint',
            'to',
            'userId',
          ].sort(),
        );
        expect(ev).toMatchObject({
          itemId: ev['id'],
          userId: USER,
          rev: 2,
          to: t.args['to'],
          actorAgentId: t.agent,
          actorTaskId: ev['task'],
          refChanged: false,
          taint: [],
        });
      });
    }
  });

  it('never lists the caller, even when the caller is the agent it waits on', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const ev = await transition(c, `assigner_agent_id = '${ASSIGNER}'`, OWNER, {
        to: 'blocked',
        waiting_on: ASSIGNER,
      });
      expect(ev['recipientAgentIds']).toEqual([ASSIGNER]);
    });
  });

  it('carries the taint labels of a tainted caller, from the flag and from inheritance, and no item text', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const ev = await transition(c, 'state = state', OWNER, { to: 'in_progress' }, true);
      expect(ev['taint']).toEqual(['web']);
      expect(JSON.stringify(ev)).not.toContain('Fix the parser');
      const { id } = await createItem(c);
      const task = await taskOf(c, OWNER, { taint: ['web', 'mcp'] });
      await callWork(c, 'state', task, { item: id, to: 'in_progress' });
      const events = await adminRows(c, EVENTS);
      expect(workItemTransitionedPayloadSchema.parse(events[1]?.['payload']).taint).toEqual([
        'web',
        'mcp',
      ]);
    });
  });

  it('puts the origin thread in the payload when the item has one', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const thread = randomUlid();
      const task = await taskOf(c, OWNER, { thread });
      const { item } = await callWork(c, 'create', task, { title: 'In a thread' });
      await callWork(c, 'state', task, { item: item.id, to: 'in_progress' });
      const [event] = await adminRows(c, EVENTS);
      expect(workItemTransitionedPayloadSchema.parse(event?.['payload']).threadId).toBe(thread);
    });
  });

  it('appends no event for a refused change, a fact, a create or a list', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'fact', task, { item: id, claim: 'seen' });
      await callWork(c, 'list', task, {});
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: { item: id, to: 'closed' } },
        'work_item_invalid',
      );
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: { item: id, to: 'open' } },
        'work_item_bad_transition',
      );
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
    });
  });
});
