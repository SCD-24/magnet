/*
 * Delegation fan-out / fan-in against real Postgres (RLS included) and Temporal: a coordinator
 * with two delegation targets gets one goal and emits two delegate_task calls in one turn; the
 * Guard ALLOWs, each child task runs as a child workflow and replies, and the coordinator resumes
 * once with both results. The agent.message subscribers must not wake anyone for the delegation
 * rows. The Policy Guard and the model step are stubs.
 * Needs DATABASE_URL and TEMPORAL_TEST_SERVER (skipped otherwise).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  createGuardStub,
  repliesWith,
  scriptByAgent,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { E2eTemporal } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  createE2ePools,
  deleteCursors,
  seedUserMessage,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type { E2ePools } from './agent-message-e2e-db-harness.js';
import { createScenarioKit } from './agent-message-e2e-scenario-harness.js';
import { createReturnKit } from './agent-message-return-harness.js';
import {
  childTasksOf,
  delegateCall,
  delegatesThenReplies,
  delegationMessages,
  startDelegationTemporal,
} from './delegation-e2e-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_MS = 60_000;
const GOAL = 'research both topics and combine the findings';
const COORDINATOR_REPLY = 'combined answer';
const MAX_DELEGATION_DEPTH_ONE = 1;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('delegation fan-in E2E', () => {
  let pools: E2ePools;
  let t: E2eTemporal;
  const guard = createGuardStub();
  const kit = createScenarioKit({
    pools: () => pools,
    temporal: () => t,
    databaseUrl: DATABASE_URL ?? '',
  });
  const returns = createReturnKit({ pools: () => pools, temporal: () => t, guard, kit });

  beforeAll(() => {
    pools = createE2ePools(DATABASE_URL ?? '');
  });

  afterAll(async () => {
    await deleteCursors(pools.admin, kit.cursors);
    await t?.close();
    await pools.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'two delegate_task calls of one turn run two child tasks and resume the coordinator once',
    async () => {
      const run = await returns.scenarioWithReturns();
      const { s } = run;
      const { x: coordinator, y: a, z: b } = s.fx.u.agents;
      t = await startDelegationTemporal(pools, guard, {
        agent: coordinator,
        canDelegateTo: [a, b],
      });
      const answers = { [a.id]: 'A found 1', [b.id]: 'B found 2' };
      const coordinatorStep = returns.recordingReply(repliesWith(), COORDINATOR_REPLY);
      const calls = [delegateCall(a.handle, 'look into A'), delegateCall(b.handle, 'look into B')];
      t.setStep(
        scriptByAgent({
          [coordinator.id]: delegatesThenReplies(calls, coordinatorStep),
          [a.id]: returns.recordingReply(repliesWith(), answers[a.id] ?? ''),
          [b.id]: returns.recordingReply(repliesWith(), answers[b.id] ?? ''),
        }),
      );

      await seedUserMessage(pools.admin, {
        ...{ userId: s.fx.u.id, text: GOAL, targetAgentId: coordinator.id },
      });
      await waitFor(async () => (await run.settle(), t.record.events.length >= 3), {
        what: 'the coordinator and both children to complete',
      });
      await run.settle();

      // One coordinator task; the delegates each have exactly one task (no wake-created ones).
      const [coordinatorTask, ...extra] = await tasksOwnedBy(
        pools.runtime,
        s.fx.u.id,
        coordinator.id,
      );
      expect(extra).toHaveLength(0);
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, a.id)).toHaveLength(1);
      expect(await tasksOwnedBy(pools.runtime, s.fx.u.id, b.id)).toHaveLength(1);
      const children = await childTasksOf(pools.runtime, s.fx.u.id, coordinatorTask?.id ?? '');
      expect(children.map((c) => c.owner_agent_id).sort()).toEqual([a.id, b.id].sort());
      for (const child of children) {
        expect(child).toMatchObject({
          delegation_depth: MAX_DELEGATION_DEPTH_ONE,
          requested_by: `agent:${coordinator.id}`,
        });
      }

      // The model got both results in ONE resumed request; the coordinator ran two steps in all.
      const steps = t.record.steps.filter((st) => st.agentId === coordinator.id);
      expect(steps).toHaveLength(2);
      const completed = steps[1]?.resume?.completed ?? [];
      expect(completed).toHaveLength(2);
      expect(completed.every((r) => !r.isError)).toBe(true);
      expect(completed.map((r) => r.toolUseId).sort()).toEqual(
        calls.map((c) => c.toolUseId).sort(),
      );
      expect(completed.map((r) => r.content).join('\n')).toContain('A found 1');
      expect(completed.map((r) => r.content).join('\n')).toContain('B found 2');

      // Delegation and result rows, with their kinds, and nothing else.
      const rows = await delegationMessages(pools.runtime, s.fx.u.id);
      const delegations = rows.filter((r) => r.kind === 'delegation');
      const results = rows.filter((r) => r.kind === 'delegation_result');
      expect(rows).toHaveLength(4);
      expect(delegations.map((r) => r.recipient_agent_id).sort()).toEqual([a.id, b.id].sort());
      expect(delegations.every((r) => r.sender_agent_id === coordinator.id)).toBe(true);
      expect(results.every((r) => r.recipient_agent_id === coordinator.id)).toBe(true);
      expect(results.map((r) => r.in_reply_to).sort()).toEqual(delegations.map((r) => r.id).sort());
      expect(new Set(results.map((r) => r.thread_id)).size).toBe(1);

      // The router started only the coordinator; every other start was a child workflow.
      expect(t.record.starts.map((st) => st.ownerAgentId)).toEqual([coordinator.id]);
      expect(guard.calls).toHaveLength(2);
    },
    TEST_MS,
  );
});
