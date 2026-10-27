/*
 * A tainted answer to an agent message is held for approval instead of returned
 * (agent-reply-return.ts), against real Postgres (RLS included) and Temporal: A messages @B, B's
 * answer carries taint and the Guard stub ASKs about tainted proposals. Once the approval is
 * granted the held-wake approval subscriber returns the answer to A's thread once and wakes A;
 * a replayed or denied decision returns nothing more. The Policy Guard and the model step are stubs.
 * Needs DATABASE_URL and TEMPORAL_TEST_SERVER (skipped otherwise).
 */
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  repliesWith,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { E2eTemporal } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  deleteCursors,
  eventsByType,
} from './agent-message-e2e-db-harness.js';
import type { AgentFixture, E2ePools } from './agent-message-e2e-db-harness.js';
import { createScenarioKit } from './agent-message-e2e-scenario-harness.js';
import {
  B_ANSWER,
  KICKOFF,
  TAINT_LABEL,
  createReturnKit,
  createUlidApprovalGuard,
  startReturnTemporal,
} from './agent-message-return-harness.js';
import type { ReturnScenario } from './agent-message-return-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_MS = 60_000;
const ULID_MIN = '0'.repeat(26); // before every event
const REPLIES_AT_ANSWER = 2; // A's ask round, then B's answer
const REPLIES_AT_FOLLOW_UP = 3;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('held answer return approval E2E', () => {
  let pools: E2ePools;
  let t: E2eTemporal;
  // Only a tainted proposal needs approval: A's untainted ask to B goes through.
  const guard = createUlidApprovalGuard({
    decide: (req) => (req.taint.length > 0 ? 'ask' : 'allow'),
  });
  const kit = createScenarioKit({
    pools: () => pools,
    temporal: () => t,
    databaseUrl: DATABASE_URL ?? '',
  });
  const returns = createReturnKit({ pools: () => pools, temporal: () => t, guard, kit });

  beforeAll(async () => {
    pools = createE2ePools(DATABASE_URL ?? '');
    t = await startReturnTemporal(pools, guard);
  }, SERVER_TIMEOUT_MS);

  afterEach(() => {
    t.setStep(repliesWith());
    guard.reset();
  });

  afterAll(async () => {
    await deleteCursors(pools.admin, kit.cursors);
    await t.close();
    await pools.close();
  }, SERVER_TIMEOUT_MS);

  /** Run to B's tainted answer (or untainted with `taint` false); A is not yet woken by it. */
  async function runToAnswer(taint: boolean): Promise<{
    run: ReturnScenario;
    userId: string;
    a: AgentFixture;
    b: AgentFixture;
    threadId: string;
  }> {
    const run = await returns.scenarioWithReturns({ withApprovals: true });
    const step = returns.answererStep(taint ? { taint: [TAINT_LABEL] } : {});
    const count = taint ? REPLIES_AT_ANSWER : REPLIES_AT_FOLLOW_UP;
    const { a, b, threadId } = await returns.runToReplies(run, step, count);
    return { run, userId: run.s.fx.u.id, a, b, threadId };
  }

  /** The taint_held notes recorded for B's held return. */
  async function heldNotes(userId: string): Promise<Record<string, unknown>[]> {
    const dropped = await eventsByType(pools.runtime, userId, 'agent.message.dropped');
    return dropped.map((e) => e.payload).filter((p) => p['reason'] === 'taint_held');
  }

  /** Record the Guard's decision on an approval, as the Policy Guard does (system trust). */
  async function decide(userId: string, approvalId: string, approved: boolean): Promise<void> {
    const payload = JSON.stringify({ approval_id: approvalId, approved, request_id: ulid() });
    await withUserContext(pools.admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'approval.decided', $2, now(), $3, 'policy-guard', 'system')`,
        [ulid(), payload, userId],
      ),
    );
    if (approved) guard.approve(approvalId);
  }

  /** The steps A ran for anything but the kickoff: its wakes by returned answers. */
  const wakesOf = (userId: string, a: AgentFixture): number =>
    t.record.steps.filter(
      (s) => s.userId === userId && s.agentId === a.id && s.userText !== KICKOFF,
    ).length;

  /** The approval id of the single held return. */
  async function approvalOf(userId: string): Promise<string> {
    const [note, ...rest] = await heldNotes(userId);
    expect(rest).toHaveLength(0);
    expect(note).toMatchObject({ reason: 'taint_held', stage: 'delivery' });
    return String(note?.['approvalId']);
  }

  /** Approve the held return and run until A has been woken by it. */
  async function approveAndWake(
    run: ReturnScenario,
    userId: string,
    a: AgentFixture,
  ): Promise<string> {
    const approvalId = await approvalOf(userId);
    await decide(userId, approvalId, true);
    await waitFor(async () => (await run.settle(), wakesOf(userId, a) >= 1), {
      what: 'A woken by the approved return',
    });
    await run.settle();
    return approvalId;
  }

  it(
    'control: an untainted answer is returned at once, without a hold or an approval',
    async () => {
      const { userId, a, b, threadId } = await runToAnswer(false);

      expect(await heldNotes(userId)).toHaveLength(0);
      expect(guard.asked).toHaveLength(0);
      const back = (await agentMessages(pools.runtime, userId, b.id))[0];
      expect(back).toMatchObject({ thread_id: threadId, recipient_agent_id: a.id });
      expect(wakesOf(userId, a)).toBe(1);
    },
    TEST_MS,
  );

  it(
    'held: a tainted answer waits for approval; nothing is returned to the sender and no wake',
    async () => {
      const { userId, a, b } = await runToAnswer(true);

      const approvalId = await approvalOf(userId);
      expect(guard.asked).toEqual([approvalId]);
      const proposed = guard.calls.filter((c) => c.agentId === b.id);
      // A lookback re-read may propose again, always under the one request id.
      expect(proposed.length).toBeGreaterThan(0);
      expect(new Set(proposed.map((c) => c.requestId)).size).toBe(1);
      expect(proposed.every((c) => c.taint.join() === TAINT_LABEL)).toBe(true);
      expect(await agentMessages(pools.runtime, userId, b.id)).toHaveLength(0);
      expect(await agentMessages(pools.runtime, userId)).toHaveLength(1);
      expect(wakesOf(userId, a)).toBe(0);
    },
    TEST_MS,
  );

  it(
    'approved: the answer is returned to the sender thread exactly once and wakes the sender once',
    async () => {
      const { run, userId, a, b, threadId } = await runToAnswer(true);

      await approveAndWake(run, userId, a);

      const [first, back, ...rest] = await agentMessages(pools.runtime, userId);
      expect(rest).toHaveLength(0);
      expect(back).toMatchObject({
        ...{ sender_agent_id: b.id, recipient_agent_id: a.id, thread_id: threadId },
        ...{ in_reply_to: first?.id, text: B_ANSWER },
      });
      expect(wakesOf(userId, a)).toBe(1);
    },
    TEST_MS,
  );

  it(
    'replayed: the same approval decision seen again adds no message and no wake',
    async () => {
      const { run, userId, a } = await runToAnswer(true);
      await approveAndWake(run, userId, a);
      const before = await agentMessages(pools.runtime, userId);

      // Rewind the approval cursor so the decision is read and handled a second time.
      await kit.setCursor(run.approvalCursor ?? '', ULID_MIN);
      await run.settle();

      expect(await agentMessages(pools.runtime, userId)).toEqual(before);
      expect(wakesOf(userId, a)).toBe(1);
    },
    TEST_MS,
  );

  it(
    'denied: nothing is returned to the sender and the sender is never woken',
    async () => {
      const { run, userId, a, b } = await runToAnswer(true);

      await decide(userId, await approvalOf(userId), false);
      await run.settle();

      expect(await agentMessages(pools.runtime, userId, b.id)).toHaveLength(0);
      expect(wakesOf(userId, a)).toBe(0);
      expect(await heldNotes(userId)).toHaveLength(1);
    },
    TEST_MS,
  );
});
