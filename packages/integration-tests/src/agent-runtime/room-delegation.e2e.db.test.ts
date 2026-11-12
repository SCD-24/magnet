/*
 * Room delegation end to end on real Postgres (RLS included) and Temporal: the real platform-api
 * room routes and POST /v1/messages, the real agent-runtime subscriber starting the real
 * `taskWorkflow`, the real prepareDelegation / collectDelegationResult activities and the real
 * buildContext offer. Only the room's current lead may delegate, to another current member,
 * whatever its can_delegate_to; a task delegated out of a room may not delegate again. The Policy
 * Guard (ALLOW) and the model step are stubs, as in the delegation E2E; the room refusals asserted
 * here are the runtime's own checks, made before the Guard is asked.
 * Needs DATABASE_URL and TEMPORAL_TEST_SERVER (skipped otherwise).
 */
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import { createGuardStub } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type {
  E2eTemporal,
  StepScript,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import { eventsByType, tasksFromEvent } from './agent-message-e2e-db-harness.js';
import type { AgentFixture, TaskRow } from './agent-message-e2e-db-harness.js';
import {
  answers,
  childTasksOf,
  delegateCall,
  delegatesThenReplies,
  offeredTools,
  startDelegationTemporal,
} from './delegation-e2e-harness.js';
import type { Coordinator } from './delegation-e2e-harness.js';
import { startRoomsE2e } from './rooms-e2e-harness.js';
import type { RoomScope, RoomsE2e } from './rooms-e2e-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'] || undefined;
const TEST_MS = 60_000;
const DELEGATE_TOOL = 'delegate_task';
const MEMBER_ANSWER = 'member finding';
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('room delegation E2E', () => {
  let e2e: RoomsE2e;
  let t: E2eTemporal;
  const guard = createGuardStub();
  const agent = (name: 'a' | 'b' | 'c'): AgentFixture => e2e.fx.u.agents[name];
  // b may delegate to c outside rooms: in a room, and once delegated out of one, it still may not.
  const coordinator = (): Coordinator => ({ agent: agent('b'), canDelegateTo: [agent('c')] });

  beforeAll(async () => {
    e2e = await startRoomsE2e(DATABASE_URL ?? '');
    t = await startDelegationTemporal(e2e.pools, guard, coordinator());
  }, SERVER_TIMEOUT_MS);

  afterAll(async () => {
    await t?.close();
    await e2e?.close();
  }, SERVER_TIMEOUT_MS);

  /** Post `text` to the room for `target`, route it and run the woken task's workflow to its end. */
  async function runTurn(
    scope: RoomScope,
    room: string,
    target: AgentFixture,
    text = 'plan the launch',
  ): Promise<TaskRow> {
    const posted = await scope.post('u', room, text, target.id);
    expect(posted.status).toBe(HTTP_ACCEPTED);
    await scope.drain();
    const [task] = await tasksFromEvent(e2e.pools.runtime, e2e.fx.u.id, posted.eventId ?? '');
    expect(task?.owner_agent_id).toBe(target.id);
    if (task === undefined) throw new Error('the message woke no task');
    await t.result(task.id);
    return task;
  }

  /** The runAgentStep inputs of one task, in order. */
  const stepsOf = (taskId: string): RunAgentStepInput[] =>
    t.record.steps.filter((s) => s.taskId === taskId);

  /** The delegate_task results the task's model got back when resumed. */
  const resultsOf = (taskId: string) => stepsOf(taskId)[1]?.resume?.completed ?? [];

  /** The tools the real buildContext offers the task's turn. */
  async function toolsOf(taskId: string, who: AgentFixture): Promise<string[]> {
    const threadId = stepsOf(taskId)[0]?.threadId ?? '';
    const turn = { userId: e2e.fx.u.id, agentId: who.id, threadId, taskId };
    return offeredTools(e2e.pools, guard, coordinator(), turn);
  }

  const children = (taskId: string) => childTasksOf(e2e.pools.runtime, e2e.fx.u.id, taskId);

  /** Delegates to `to` in one turn, then answers MEMBER_ANSWER once resumed. */
  const delegates = (to: AgentFixture[]): StepScript =>
    delegatesThenReplies(
      to.map((x) => delegateCall(x.handle, `look into ${x.handle}`)),
      answers(e2e.pools.admin, MEMBER_ANSWER),
    );

  /** Route steps by agent; every other agent answers MEMBER_ANSWER. */
  const steps = (scripts: Record<string, StepScript>): StepScript => {
    const answer = answers(e2e.pools.admin, MEMBER_ANSWER);
    return (input) => (scripts[input.agentId] ?? answer)(input);
  };

  /** The one delegate_task result of a resumed task: no error, the member's answer. */
  function expectAnswered(taskId: string): void {
    const results = resultsOf(taskId);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ isError: false });
    expect(results[0]?.content).toContain(MEMBER_ANSWER);
  }

  /** Change the room's lead through PATCH /v1/rooms/:id. */
  async function setLead(room: string, lead: AgentFixture): Promise<void> {
    const got = await e2e.api<{ version: number }>('u', 'GET', `/v1/rooms/${room}`);
    const patched = await e2e.api('u', 'PATCH', `/v1/rooms/${room}`, {
      lead_agent_id: lead.id,
      expected_version: got.body.version,
    });
    expect(patched.status).toBe(HTTP_OK);
  }

  it(
    'the lead delegates to a member outside its can_delegate_to and gets the result back',
    async () => {
      const [a, b] = [agent('a'), agent('b')];
      const room = await e2e.createRoom({ agents: [a, b, agent('c')], lead: a });
      t.setStep(steps({ [a.id]: delegates([b]) }));
      const { id: lead } = await runTurn(e2e.scope(t.temporal), room, a);
      expect(await toolsOf(lead, a)).toContain(DELEGATE_TOOL);
      const [child, ...more] = await children(lead);
      expect(more).toEqual([]);
      expect(child).toMatchObject({ owner_agent_id: b.id, requested_by: `agent:${a.id}` });
      expectAnswered(lead);
      expect(stepsOf(child?.id ?? '')).toHaveLength(1);
    },
    TEST_MS,
  );

  it(
    'a non-lead is not offered delegate_task and is refused when it calls it',
    async () => {
      const [a, b, c] = [agent('a'), agent('b'), agent('c')];
      const room = await e2e.createRoom({ agents: [a, b, c], lead: a });
      t.setStep(steps({ [b.id]: delegates([c]) }));
      const { id: task } = await runTurn(e2e.scope(t.temporal), room, b);
      expect(await toolsOf(task, b)).not.toContain(DELEGATE_TOOL);
      const [refusal] = resultsOf(task);
      expect(refusal).toMatchObject({ isError: true });
      expect(refusal?.content).toContain('room_delegate_not_lead');
      expect(await children(task)).toEqual([]);
    },
    TEST_MS,
  );

  it(
    'after the lead changes the new lead delegates and the old lead is refused',
    async () => {
      const [a, b, c] = [agent('a'), agent('b'), agent('c')];
      const room = await e2e.createRoom({ agents: [a, b, c], lead: a });
      await setLead(room, b);
      t.setStep(steps({ [a.id]: delegates([c]), [b.id]: delegates([c]) }));
      const scope = e2e.scope(t.temporal);
      const { id: newLead } = await runTurn(scope, room, b);
      expect(await toolsOf(newLead, b)).toContain(DELEGATE_TOOL);
      expect((await children(newLead)).map((x) => x.owner_agent_id)).toEqual([c.id]);
      expectAnswered(newLead);
      const { id: oldLead } = await runTurn(scope, room, a);
      expect(await toolsOf(oldLead, a)).not.toContain(DELEGATE_TOOL);
      expect(resultsOf(oldLead)[0]?.content).toContain('room_delegate_not_lead');
      expect(await children(oldLead)).toEqual([]);
    },
    TEST_MS,
  );

  it(
    'a member added after the room was created can be delegated to',
    async () => {
      const a = agent('a');
      const room = await e2e.createRoom({ agents: [a, agent('b')], lead: a });
      const late = await e2e.newUAgent();
      const added = await e2e.api('u', 'PUT', `/v1/rooms/${room}/members/${late.id}`, {
        wake: 'mention',
      });
      expect(added.status).toBe(HTTP_CREATED);
      t.setStep(steps({ [a.id]: delegates([late]) }));
      const { id: lead } = await runTurn(e2e.scope(t.temporal), room, a);
      expect((await children(lead)).map((x) => x.owner_agent_id)).toEqual([late.id]);
      expectAnswered(lead);
    },
    TEST_MS,
  );

  it(
    'a task delegated out of a room is not offered delegate_task and is refused',
    async () => {
      const [a, b, c] = [agent('a'), agent('b'), agent('c')];
      const room = await e2e.createRoom({ agents: [a, b, c], lead: a });
      t.setStep(steps({ [a.id]: delegates([b]), [b.id]: delegates([c]) }));
      const { id: lead } = await runTurn(e2e.scope(t.temporal), room, a);
      const [child] = await children(lead);
      const childId = child?.id ?? '';
      expect(child?.owner_agent_id).toBe(b.id);
      expect(await toolsOf(childId, b)).not.toContain(DELEGATE_TOOL);
      const [refusal] = resultsOf(childId);
      expect(refusal).toMatchObject({ isError: true });
      expect(refusal?.content).toContain('room_delegation_depth_exceeded');
      expect(await children(childId)).toEqual([]);
      // The lead still gets the child's answer.
      expectAnswered(lead);
    },
    TEST_MS,
  );

  it(
    'delegations do not use up the room wake cap: a member @mentioned after them is woken',
    async () => {
      const [a, b, c] = [agent('a'), agent('b'), agent('c')];
      const room = await e2e.createRoom({ agents: [a, b, c], lead: a });
      t.setStep(steps({ [a.id]: delegates([b, c]) }));
      const scope = e2e.scope(t.temporal);
      const lead = await runTurn(scope, room, a);
      const delegated = await children(lead.id);
      expect(delegated.map((x) => x.owner_agent_id).sort()).toEqual([b.id, c.id].sort());
      // The children are in the lead's conversation, so the per-conversation backstop counts them.
      expect(lead.correlation_id).not.toBeNull();
      expect(delegated.map((x) => x.correlation_id)).toEqual([
        lead.correlation_id,
        lead.correlation_id,
      ]);
      const mention = await scope.post('u', room, `@${b.handle} one more thing`);
      await scope.drain();
      const woken = await tasksFromEvent(e2e.pools.runtime, e2e.fx.u.id, mention.eventId ?? '');
      expect(woken.map((x) => [x.owner_agent_id, x.requested_by])).toEqual([[b.id, 'user']]);
      const capped = await eventsByType(e2e.pools.runtime, e2e.fx.u.id, EVENT_TYPES.roomWakeCapped);
      expect(capped.filter((ev) => ev.payload['roomId'] === room)).toEqual([]);
      await t.result(woken[0]?.id ?? '');
    },
    TEST_MS,
  );
});
