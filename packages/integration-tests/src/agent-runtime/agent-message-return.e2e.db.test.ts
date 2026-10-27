/*
 * The answer to an agent message comes back to the sender (agent-reply-return.ts), against real
 * Postgres (RLS included) and Temporal: A, in a user chat thread T, messages @B; B's final answer
 * is returned to A in T and wakes A there, once. The Policy Guard and the model step are stubs.
 * Needs DATABASE_URL and TEMPORAL_TEST_SERVER (skipped otherwise).
 */
import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  createGuardStub,
  repliesWith,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { E2eTemporal } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  deleteCursors,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type { E2ePools } from './agent-message-e2e-db-harness.js';
import { createScenarioKit } from './agent-message-e2e-scenario-harness.js';
import {
  B_ANSWER,
  KICKOFF,
  createReturnKit,
  startReturnTemporal,
} from './agent-message-return-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_MS = 60_000;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('agent message answer return E2E', () => {
  let pools: E2ePools;
  let t: E2eTemporal;
  const guard = createGuardStub();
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

  afterEach(() => t.setStep(repliesWith()));

  afterAll(async () => {
    await deleteCursors(pools.admin, kit.cursors);
    await t.close();
    await pools.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'a text-only answer of B comes back to A in thread T once and wakes A there',
    async () => {
      const run = await returns.scenarioWithReturns();
      const { s } = run;
      const { a, b, threadId } = await returns.runToFollowUp(run, returns.answererStep());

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
      const run = await returns.scenarioWithReturns();
      const { s } = run;
      const a = s.fx.u.agents.x;
      const { b, threadId } = await returns.runToFollowUp(run, returns.explicitStep(a));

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
