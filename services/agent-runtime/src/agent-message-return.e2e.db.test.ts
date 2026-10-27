/*
 * The answer to an agent message comes back to the sender (agent-reply-return.ts), against real
 * Postgres (RLS included) and Temporal: A, in a user chat thread T, messages @B; B's final answer
 * is returned to A in T and wakes A there, once. The Policy Guard and the model step are stubs.
 * Needs DATABASE_URL and TEMPORAL_TEST_SERVER (skipped otherwise).
 */
import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { monotonicFactory, ulid } from 'ulid';
import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from './__fixtures__/temporal.js';
import { createSendAgentMessage } from './agent-message.js';
import {
  createGuardStub,
  createRegistryAgents,
  messageCall,
  repliesWith,
  scriptByAgent,
  sendsThenReplies,
  startE2eTemporal,
  waitFor,
} from './agent-message-e2e-harness.js';
import type { E2eTemporal, StepScript } from './agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  deleteCursors,
  eventsByType,
  seedUserMessage,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type { AgentFixture, E2ePools } from './agent-message-e2e-db-harness.js';
import { createScenarioKit } from './agent-message-e2e-scenario-harness.js';
import type { Scenario } from './agent-message-e2e-scenario-harness.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
} from './agent-reply-return.js';
import { scopePoolToTenants } from './tenant-agents-harness.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_MS = 60_000;
const KICKOFF = 'ask B something';
const A_FOLLOW_UP = 'A has read the answer';
const B_ANSWER = 'B answers: 42';

describe.skipIf(!DATABASE_URL || !temporalEnabled)('agent message answer return E2E', () => {
  let pools: E2ePools;
  let t: E2eTemporal;
  const guard = createGuardStub();
  const kit = createScenarioKit({
    pools: () => pools,
    temporal: () => t,
    databaseUrl: DATABASE_URL ?? '',
  });

  beforeAll(async () => {
    pools = createE2ePools(DATABASE_URL ?? '');
    const send = createSendAgentMessage({
      pool: pools.runtime,
      agents: createRegistryAgents(pools.admin),
      guard,
      newId: monotonicFactory(),
    });
    t = await startE2eTemporal({ sendAgentMessage: (input) => send(input) });
  }, SERVER_TIMEOUT_MS);

  afterEach(() => t.setStep(repliesWith()));

  afterAll(async () => {
    await deleteCursors(pools.admin, kit.cursors);
    await t.close();
    await pools.close();
  }, SERVER_TIMEOUT_MS);

  /** Insert an agent.reply event as the worker's step does; returns its id. */
  async function writeReply(input: Parameters<StepScript>[0], text: string): Promise<string> {
    const id = ulid();
    const { taskId, userId, agentId, threadId } = input;
    const payload = JSON.stringify({ taskId, threadId, agentId, text });
    await withUserContext(pools.admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [id, agentId, taskId, payload, userId],
      ),
    );
    return id;
  }

  /** A step that also records the agent.reply event of the reply it ends with. */
  const recordingReply =
    (base: StepScript, text: string): StepScript =>
    async (input) => {
      const result = await base(input);
      if (result.kind !== 'replied') return result;
      return { ...result, replyEventId: await writeReply(input, text) };
    };

  /** A's step: asks @B once (its first task), then replies; a follow-up task just replies. */
  const askerStep = (b: AgentFixture): StepScript =>
    recordingReply(
      (input) =>
        input.userText === KICKOFF
          ? sendsThenReplies([messageCall(b.handle, 'what is the answer?')])(input)
          : repliesWith()(input),
      A_FOLLOW_UP,
    );

  /** B answers in text only (the auto-return case). */
  const answererStep = (): StepScript => recordingReply(repliesWith(), B_ANSWER);

  /** B answers explicitly with send_agent_message in_reply_to the first message, then replies. */
  const explicitStep = (a: AgentFixture): StepScript =>
    recordingReply(async (input) => {
      if (input.resume !== undefined) return repliesWith()(input);
      const first = (await agentMessages(pools.runtime, input.userId, a.id))[0];
      const call = messageCall(a.handle, 'explicit answer', ulid(), { in_reply_to: first?.id });
      return sendsThenReplies([call])(input);
    }, B_ANSWER);

  /** A scenario plus the two return subscribers, their cursors primed at now. */
  async function scenarioWithReturns(): Promise<{ s: Scenario; settle: () => Promise<void> }> {
    const s = await kit.scenario();
    const { admin, runtime } = pools;
    const deps = (cursorName: string): SubscriberDeps => ({
      pool: scopePoolToTenants(runtime, s.fx.userIds),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: createRegistryAgents(admin, s.fx.userIds),
      temporal: { workflow: { start: () => Promise.resolve({}) } },
      logger: createLogger('e2e', 'silent'),
      guard,
      cursorName,
    });
    const names = [`e2e-return-${s.fx.suffix}`, `e2e-return-failed-${s.fx.suffix}`];
    kit.cursors.push(...names);
    const returns: Subscriber[] = [
      createAgentReplyReturnSubscriber(deps(names[0] ?? '')),
      createTaskFailedReturnSubscriber(deps(names[1] ?? '')),
    ];
    await Promise.all(returns.map((r) => r.drain())); // seeds the cursors before any event
    const settle = async (): Promise<void> => {
      await s.settle();
      await Promise.all(returns.map((r) => r.drain()));
      await s.settle();
    };
    return { s, settle };
  }

  /** Run until A's follow-up reply exists, then settle so a wrongly written return would show. */
  async function runToFollowUp(
    s: Scenario,
    settle: () => Promise<void>,
    step: StepScript,
  ): Promise<{ a: AgentFixture; b: AgentFixture; threadId: string }> {
    const { a, b } = { a: s.fx.u.agents.x, b: s.fx.u.agents.y };
    t.setStep(scriptByAgent({ [a.id]: askerStep(b), [b.id]: step }));
    const { threadId } = await seedUserMessage(pools.admin, {
      ...{ userId: s.fx.u.id, text: KICKOFF, targetAgentId: a.id },
    });
    const replies = async (): Promise<number> =>
      (await eventsByType(pools.runtime, s.fx.u.id, 'agent.reply')).length;
    await waitFor(async () => (await settle(), (await replies()) >= 3), {
      what: 'A, B and A follow-up replies',
    });
    await settle();
    return { a, b, threadId };
  }

  it(
    'a text-only answer of B comes back to A in thread T once and wakes A there',
    async () => {
      const { s, settle } = await scenarioWithReturns();
      const { a, b, threadId } = await runToFollowUp(s, settle, answererStep());

      const rows = await agentMessages(pools.runtime, s.fx.u.id);
      expect(rows.map((r) => [r.sender_agent_id, r.recipient_agent_id])).toEqual([
        [a.id, b.id],
        [b.id, a.id],
      ]);
      const [first, back] = rows;
      expect(back).toMatchObject({ thread_id: threadId, in_reply_to: first?.id, text: B_ANSWER });
      expect(back?.hop).toBe((first?.hop ?? 0) + 1);
      expect(back?.correlation_id).toBe(first?.correlation_id);

      const woken = t.record.steps.filter(
        (st) => st.userId === s.fx.u.id && st.agentId === a.id && st.userText !== KICKOFF,
      );
      expect(woken).toHaveLength(1);
      expect(woken[0]).toMatchObject({ threadId });
      expect(woken[0]?.userText).toContain(`@${b.handle}`);
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, a.id)).toHaveLength(2);
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, b.id)).toHaveLength(1);
    },
    TEST_MS,
  );

  it(
    'an explicit in_reply_to answer of B is not returned a second time',
    async () => {
      const { s, settle } = await scenarioWithReturns();
      const a = s.fx.u.agents.x;
      const { b, threadId } = await runToFollowUp(s, settle, explicitStep(a));

      const rows = await agentMessages(pools.runtime, s.fx.u.id);
      expect(rows).toHaveLength(2);
      const [first, explicit] = rows;
      expect(explicit).toMatchObject({
        ...{ sender_agent_id: b.id, recipient_agent_id: a.id, thread_id: threadId },
        ...{ in_reply_to: first?.id, text: 'explicit answer' },
      });
      expect(await agentMessages(pools.runtime, s.fx.u.id, b.id)).toHaveLength(1);
    },
    TEST_MS,
  );
});
