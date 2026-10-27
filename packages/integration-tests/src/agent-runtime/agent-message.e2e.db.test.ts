import { AGENT_RUNTIME_QUEUE, TASK_WORKFLOW_NAME, workflowIdFor } from '@magnet/runtime-contracts';
import { decodeTime, monotonicFactory, ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  AgentMessageItem,
  AgentMessageStreamFrame,
} from '../../../../packages/api-contract/src/agent-messages.js';
import { createSendAgentMessage } from '../../../../services/agent-runtime/src/agent-message.js';
import {
  approvalIdFor,
  createGuardStub,
  createRegistryAgents,
  messageCall,
  repliesWith,
  scriptByAgent,
  sendsThenReplies,
  startE2eTemporal,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type {
  E2eTemporal,
  GuardStub,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  cursorOf,
  deleteCursors,
  eventsByType,
  seedTask,
  seedUserMessage,
  sendAs,
  tasksFromEvent,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type { E2ePools, SendActivity } from './agent-message-e2e-db-harness.js';
import { createScenarioKit, sentId, tick } from './agent-message-e2e-scenario-harness.js';
import type { ChannelTaskInput } from '../../../../services/agent-runtime/src/delivery-types.js';
import { CURSOR_LOOKBACK_MS } from '../../../../services/agent-runtime/src/subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_MS = 60_000;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('agent-to-agent message delivery E2E', () => {
  let pools: E2ePools;
  let t: E2eTemporal;
  let guard: GuardStub;
  let send: SendActivity;
  const askIds = new Set<string>();
  const kit = createScenarioKit({
    pools: () => pools,
    temporal: () => t,
    databaseUrl: DATABASE_URL ?? '',
  });
  const { scenario, scoped, eventOf, expectRanOnce, withPlatform } = kit;
  const sendCtx = () => ({ send, runtime: pools.runtime });

  beforeAll(async () => {
    pools = createE2ePools(DATABASE_URL ?? '');
    guard = createGuardStub({ decide: (req) => (askIds.has(req.requestId) ? 'ask' : 'allow') });
    send = createSendAgentMessage({
      pool: pools.runtime,
      agents: createRegistryAgents(pools.admin),
      guard,
      newId: monotonicFactory(),
    });
    t = await startE2eTemporal({ sendAgentMessage: (input) => send(input) });
  }, SERVER_TIMEOUT_MS);

  afterAll(async () => {
    await deleteCursors(pools.admin, kit.cursors);
    await t.close();
    await pools.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'happy path: one message, one event, one recipient task and one workflow',
    async () => {
      const { fx, delivery } = await scenario();
      const { x, y } = fx.u.agents;
      const { result, taskId } = await sendAs(sendCtx(), x, y.handle, 'hello Y');
      expect(result).toMatchObject({ status: 'sent', duplicate: false });

      const rows = await agentMessages(pools.runtime, fx.u.id);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row).toMatchObject({
        ...{ id: sentId(result), sender_agent_id: x.id, recipient_agent_id: y.id },
        ...{ sender_task_id: taskId, text: 'hello Y' },
      });
      const events = await eventsByType(pools.runtime, fx.u.id, 'agent.message');
      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event?.id).toBe(row?.event_id);
      expect(event?.trust).toBe('untrusted');
      expect(event?.source).toBe(`agent:${x.id}`);
      expect(event?.payload).not.toHaveProperty('text');
      expect(JSON.stringify(event?.payload)).not.toContain('hello Y');

      await delivery.drain();
      const tasks = await tasksOwnedBy(pools.runtime, fx.u.id, y.id);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        ...{ source_event_id: event?.id, hop: row?.hop },
        ...{ correlation_id: row?.correlation_id, requested_by: `agent:${x.id}` },
      });
      await expectRanOnce(tasks[0]?.id ?? '');
    },
    TEST_MS,
  );

  it(
    'history: GET /v1/threads/{id}/events returns the agent_message item',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const { result } = await sendAs(sendCtx(), x, y.handle, 'history text');
      const messageId = sentId(result);
      const row = (await agentMessages(pools.runtime, s.fx.u.id))[0];
      await s.settle();

      const page = await withPlatform(s.fx, (p) => p.getThreadEvents('u', messageId));
      expect(page.status).toBe(200);
      const items = page.events.filter((e) => e.type === 'agent_message');
      expect(items).toHaveLength(1);
      expect(AgentMessageItem.parse(items[0])).toMatchObject({
        ...{ id: (await eventOf(s.fx.u.id, messageId)).id, thread_id: row?.thread_id },
        ...{ sender_agent_id: x.id, recipient_agent_id: y.id },
        ...{ correlation_id: row?.correlation_id, hop: row?.hop, text: 'history text' },
      });
    },
    TEST_MS,
  );

  it(
    'stream: the /v1/stream frame for the agent message arrives once',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      await withPlatform(s.fx, async (p) => {
        const stream = await p.openStream('u');
        await kit.awaitStreamReady(stream, s.fx);
        const { result } = await sendAs(sendCtx(), x, y.handle, 'stream text');
        const eventId = (await eventOf(s.fx.u.id, sentId(result))).id;
        await s.delivery.drain();
        await s.delivery.drain();
        const frame = await stream.waitForFrame((f) => f.event?.id === eventId);
        expect(AgentMessageStreamFrame.parse(frame).event).toMatchObject({
          ...{ id: eventId, text: 'stream text' },
          ...{ sender_agent_id: x.id, recipient_agent_id: y.id },
        });
        // The task.created frame follows the delivery, so earlier frames have been flushed.
        const task = (await tasksFromEvent(pools.runtime, s.fx.u.id, eventId))[0];
        await stream.waitForFrame(
          (f) => f.event?.type === 'task.created' && f.event['task_id'] === task?.id,
        );
        expect(stream.frames.filter((f) => f.event?.id === eventId)).toHaveLength(1);
        stream.close();
      });
    },
    TEST_MS,
  );

  it(
    'right agent only: no task for X or Z, the message.received router is untouched',
    async () => {
      const s = await scenario();
      const { x, y, z } = s.fx.u.agents;
      const { result, taskId } = await sendAs(sendCtx(), x, y.handle, 'only for Y');
      const eventId = (await eventOf(s.fx.u.id, sentId(result))).id;
      await s.settle();

      const forEvent = await tasksFromEvent(pools.runtime, s.fx.u.id, eventId);
      expect(forEvent.map((tk) => tk.owner_agent_id)).toEqual([y.id]);
      const ownedByX = await tasksOwnedBy(pools.runtime, s.fx.u.id, x.id);
      expect(ownedByX.map((tk) => tk.id)).toEqual([taskId]); // only X's own sender task
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, z.id)).toHaveLength(0);
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id)).toHaveLength(1);
      expect(await cursorOf(pools.admin, s.names.router)).not.toBe(eventId);
      const starts = t.record.starts.filter((st) => st.userId === s.fx.u.id);
      expect(starts.map((st) => st.ownerAgentId)).toEqual([y.id]);
    },
    TEST_MS,
  );

  it(
    'ordering: history and Y tasks follow send order, interleaved with message.received',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const threadId = ulid();
      const mono = monotonicFactory();
      const ids = [threadId]; // the first newId() is m1's message id, which names the thread
      const ctx = {
        runtime: pools.runtime,
        send: createSendAgentMessage({
          pool: pools.runtime,
          agents: createRegistryAgents(pools.admin),
          guard,
          newId: () => ids.shift() ?? mono(),
        }),
      };
      const taskId = await seedTask(pools.runtime, { userId: s.fx.u.id, ownerAgentId: x.id });
      const before = await seedUserMessage(pools.admin, { userId: s.fx.u.id, threadId });
      await tick();
      const m1 = await sendAs(ctx, x, y.handle, 'm1', { taskId });
      await tick();
      const extra = { in_reply_to: sentId(m1.result) };
      const m2 = await sendAs(ctx, x, y.handle, 'm2', { taskId, extra });
      await tick();
      const m3 = await sendAs(ctx, x, y.handle, 'm3', { taskId, extra });
      await tick();
      const after = await seedUserMessage(pools.admin, { userId: s.fx.u.id, threadId });
      await s.settle();

      const sent = [m1, m2, m3].map((m) => sentId(m.result));
      expect(sent[0]).toBe(threadId);
      const eventIds: string[] = [];
      for (const id of sent) eventIds.push((await eventOf(s.fx.u.id, id)).id);
      const page = await withPlatform(s.fx, (p) => p.getThreadEvents('u', threadId));
      const kinds = ['agent_message', 'message.received'];
      const items = page.events.filter((e) => kinds.includes(e.type));
      expect(items.map((e) => e.id)).toEqual([before.eventId, ...eventIds, after.eventId]);
      const expected = ['message.received', 'm1', 'm2', 'm3', 'message.received'];
      expect(items.map((e) => e.text ?? e.type)).toEqual(expected);

      const tasks = await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id);
      expect(tasks).toHaveLength(3);
      const bySource = eventIds.map((id) => tasks.find((tk) => tk.source_event_id === id)?.id);
      expect(bySource).not.toContain(undefined);
      const startOrder = t.record.starts
        .filter((st) => st.userId === s.fx.u.id && st.ownerAgentId === y.id)
        .map((st) => st.taskId);
      expect(startOrder).toEqual(bySource);
    },
    TEST_MS,
  );

  it(
    'idempotency (send): the same requestId, sequential or concurrent, sends once',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const taskId = await seedTask(pools.runtime, { userId: s.fx.u.id, ownerAgentId: x.id });
      const call = (requestId: string) =>
        sendAs(sendCtx(), x, y.handle, 'once', { taskId, requestId });

      const seqId = ulid();
      const first = await call(seqId);
      const second = await call(seqId);
      expect(sentId(second.result)).toBe(sentId(first.result));
      expect(second.result).toMatchObject({ duplicate: true });

      const conId = ulid();
      const [a, b] = await Promise.all([call(conId), call(conId)]);
      expect(sentId(a.result)).toBe(sentId(b.result));

      const rows = await agentMessages(pools.runtime, s.fx.u.id, x.id);
      expect(rows.map((r) => r.idempotency_key).sort()).toEqual([seqId, conId].sort());
      expect(await eventsByType(pools.runtime, s.fx.u.id, 'agent.message')).toHaveLength(2);
    },
    TEST_MS,
  );

  it(
    'idempotency (delivery): re-drains, a cursor rewind and racing subscribers give one task',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const { result } = await sendAs(sendCtx(), x, y.handle, 'deliver once');
      const eventId = (await eventOf(s.fx.u.id, sentId(result))).id;

      await s.delivery.drain();
      await s.delivery.drain();
      // Rewind the cursor by the lookback window, as a replay after a restart would.
      const current = (await cursorOf(pools.admin, s.names.agentMessages)) ?? eventId;
      const rewound = ulid(Math.max(decodeTime(current) - CURSOR_LOOKBACK_MS, 0));
      await kit.setCursor(s.names.agentMessages, rewound);
      await s.delivery.drain();
      await Promise.all([s.makeDelivery().drain(), s.makeDelivery().drain(), s.delivery.drain()]);

      const tasks = await tasksFromEvent(pools.runtime, s.fx.u.id, eventId);
      expect(tasks).toHaveLength(1);
      await expectRanOnce(tasks[0]?.id ?? '');
    },
    TEST_MS,
  );

  it(
    'idempotency (delivery): a subscriber restarted mid-batch delivers each message once',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const taskId = await seedTask(pools.runtime, { userId: s.fx.u.id, ownerAgentId: x.id });
      for (const text of ['b1', 'b2', 'b3']) {
        await sendAs(sendCtx(), x, y.handle, text, { taskId });
      }
      // The second workflow start "crashes": its task row exists, the cursor stops after b1.
      const crashing = s.makeDelivery(scoped(s.fx, 2));
      await crashing.drain();
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id)).toHaveLength(2);

      const restarted = s.makeDelivery();
      await restarted.drain();
      await crashing.stop();
      await restarted.drain();

      const tasks = await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id);
      expect(tasks).toHaveLength(3);
      for (const task of tasks) await expectRanOnce(task.id);
      expect(await agentMessages(pools.runtime, s.fx.u.id)).toHaveLength(3);
    },
    TEST_MS,
  );

  it(
    'approval: ASK suspends the sender with no message; once approved it is sent and delivered once',
    async () => {
      const s = await scenario();
      const { x, y } = s.fx.u.agents;
      const requestId = ulid();
      const approvalId = approvalIdFor(requestId);
      const taskId = await seedTask(pools.runtime, { userId: s.fx.u.id, ownerAgentId: x.id });
      askIds.add(requestId);
      const call = messageCall(y.handle, 'approve me', requestId);
      t.setStep(scriptByAgent({ [x.id]: sendsThenReplies([call]) }));
      try {
        const input: ChannelTaskInput = {
          ...{ taskId, userId: s.fx.u.id, ownerAgentId: x.id, threadId: ulid() },
          ...{ sourceEventId: ulid(), mode: 'normal', userText: 'go' },
        };
        await scoped(s.fx).workflow.start(TASK_WORKFLOW_NAME, {
          taskQueue: AGENT_RUNTIME_QUEUE,
          workflowId: workflowIdFor(taskId),
          args: [input],
        });
        const awaiting = (st: { taskId: string; status: string }): boolean =>
          st.taskId === taskId && st.status === 'awaiting_approval';
        await waitFor(() => t.record.statuses.some(awaiting), { what: 'awaiting_approval' });
        expect(await agentMessages(pools.runtime, s.fx.u.id)).toHaveLength(0);
        expect(await eventsByType(pools.runtime, s.fx.u.id, 'agent.message')).toHaveLength(0);
        expect(guard.asked).toContain(approvalId);
        await s.settle();
        expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id)).toHaveLength(0);

        guard.approve(approvalId);
        await t.resolveApproval(taskId, approvalId, true);
        await t.result(taskId);

        const sends = t.record.sends.filter((r) => r.input.taskId === taskId);
        expect(sends.map((r) => r.input.requestId)).toEqual([requestId, requestId]);
        expect(sends.map((r) => r.result.status)).toEqual(['awaiting_approval', 'sent']);
        const rows = await agentMessages(pools.runtime, s.fx.u.id, x.id);
        expect(rows).toHaveLength(1);
        expect(await eventsByType(pools.runtime, s.fx.u.id, 'agent.message')).toHaveLength(1);

        await s.settle();
        await s.delivery.drain();
        const tasks = await tasksOwnedBy(pools.runtime, s.fx.u.id, y.id);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]?.source_event_id).toBe(rows[0]?.event_id);
        await expectRanOnce(tasks[0]?.id ?? '');
      } finally {
        t.setStep(repliesWith());
        askIds.delete(requestId);
      }
    },
    TEST_MS,
  );
});
