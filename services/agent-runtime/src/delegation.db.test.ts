import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareDelegationInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { collectDelegationResult } from './delegation-result.js';
import { prepareDelegation } from './delegation.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ORIGIN = [{ host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' }];
const TASK_TEXT = 'compare the two vendor quotes';
const CRITERIA = 'a table with prices';
const REPLY_TEXT = 'vendor B is cheaper by 12%';
const ACTIVE_VERSION = 3;

describe.skipIf(!DATABASE_URL)('delegation activities against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, leadId, workerId, parentTaskId, parentThread] = [
    ulid(),
    ulid(),
    ulid(),
    ulid(),
    ulid(),
  ];
  const correlationId = ulid();
  const runId = ulid();
  const proposeAction = vi.fn(() =>
    Promise.resolve({ outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome),
  );
  const agents = {
    resolveHandle: () => Promise.resolve({ id: workerId }),
    getAgent: ({ agentId }: { agentId: string }) =>
      Promise.resolve(
        agentId === leadId
          ? { handle: 'lead', canDelegateTo: [workerId], definitionVersion: '1' }
          : { handle: 'worker', definitionVersion: String(ACTIVE_VERSION) },
      ),
  };
  const prepare = prepareDelegation({
    pool: runtime,
    agents,
    guard: { proposeAction },
    newId: ulid,
  });
  const collect = collectDelegationResult({ pool: runtime, agents, newId: ulid });
  const request: PrepareDelegationInput = {
    ...{ userId, taskId: parentTaskId, senderAgentId: leadId, definitionVersion: '1' },
    ...{ requestId: ulid(), threadId: parentThread, taint: ['web'], origin: ORIGIN },
    input: { recipient: '@worker', task: TASK_TEXT, acceptance_criteria: CRITERIA },
  };

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `dlg-${userId}`,
      ]);
      for (const id of [leadId, workerId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop, correlation_id, run_id)
         VALUES ($1, $2, 'coordinate', 'running', $3, $4, 'normal', 0, $5, 'user', 1, $6, $7)`,
        [parentTaskId, leadId, `wf-${parentTaskId}`, userId, ulid(), correlationId, runId],
      ),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const query = <R extends pg.QueryResultRow>(sql: string, params: unknown[]) =>
    withUserContext(admin, userId, async (c) => (await c.query<R>(sql, params)).rows);

  it(
    'writes the delegation row and the child task once, and a retry returns the same child input',
    async () => {
      const first = await prepare(request);
      const again = await prepare(request);
      expect(again).toEqual(first);
      if (first.status !== 'delegated') throw new Error(`not delegated: ${JSON.stringify(first)}`);
      const messages = await query<Record<string, unknown>>(
        `SELECT id, kind, sender_agent_id, recipient_agent_id, thread_id, correlation_id, hop, text, event_id
           FROM runtime.agent_message WHERE sender_task_id = $1`,
        [parentTaskId],
      );
      expect(messages).toEqual([
        {
          ...{ id: first.messageId, kind: 'delegation', sender_agent_id: leadId },
          ...{
            recipient_agent_id: workerId,
            thread_id: first.messageId,
            correlation_id: correlationId,
          },
          ...{ hop: 2, text: `${TASK_TEXT}\n\nAcceptance criteria:\n${CRITERIA}` },
          event_id: first.childInput.sourceEventId,
        },
      ]);
      const [event] = await query<{ payload: Record<string, unknown> }>(
        'SELECT payload FROM event_log.event WHERE id = $1',
        [first.childInput.sourceEventId],
      );
      expect(event?.payload).toMatchObject({
        kind: 'delegation',
        senderThreadId: parentThread,
        taint: ['web'],
        origin: ORIGIN,
      });
      expect(JSON.stringify(event?.payload)).not.toContain('vendor');
      const tasks = await query<Record<string, unknown>>(
        `SELECT id, owner_agent_id, parent_task_id, delegation_depth, requested_by, source_event_id,
                definition_version, goal, hop, correlation_id, run_id
           FROM runtime.task WHERE parent_task_id = $1`,
        [parentTaskId],
      );
      expect(tasks).toEqual([
        {
          ...{ id: first.childTaskId, owner_agent_id: workerId, parent_task_id: parentTaskId },
          ...{ delegation_depth: 1, requested_by: `agent:${leadId}` },
          ...{
            source_event_id: first.childInput.sourceEventId,
            definition_version: ACTIVE_VERSION,
          },
          ...{
            goal: `Complete a task delegated by agent ${leadId}`,
            hop: 2,
            correlation_id: correlationId,
            run_id: runId,
          },
        },
      ]);
      expect(first.childInput).toMatchObject({
        ...{ taskId: first.childTaskId, userId, ownerAgentId: workerId, threadId: first.messageId },
        ...{ mode: 'normal', taint: ['web'], origin: ORIGIN },
      });
      expect(first.childInput.userText).toContain('@lead delegated this task to you.');
      expect(first.childInput.userText).toContain(CRITERIA);
    },
    TIMEOUT_MS,
  );

  it(
    "writes the delegate's result once in the coordinator thread and returns it framed with its taint",
    async () => {
      const res = await prepare({ ...request, requestId: ulid() });
      if (res.status !== 'delegated') throw new Error('not delegated');
      const reply = {
        taskId: res.childTaskId,
        threadId: res.messageId,
        agentId: workerId,
        text: REPLY_TEXT,
        taint: ['web'],
        origin: ORIGIN,
      };
      await query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [ulid(), workerId, res.childTaskId, JSON.stringify(reply), userId],
      );
      const input = {
        ...{ userId, taskId: parentTaskId, senderAgentId: leadId, messageId: res.messageId },
        ...{
          childTaskId: res.childTaskId,
          recipientAgentId: workerId,
          outcome: 'completed' as const,
        },
      };
      // A room post the delegate makes after its answer has the same type and task_id.
      const post = { ...reply, threadId: ulid(), text: 'posted to a room', via: 'room_post' };
      await query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [ulid(), workerId, res.childTaskId, JSON.stringify(post), userId],
      );
      const first = await collect(input);
      expect(await collect(input)).toEqual(first);
      expect(first).toMatchObject({ isError: false, taint: ['web'], origin: ORIGIN });
      expect(first.content).not.toContain('posted to a room');
      expect(first.content).toContain("This is @worker's result for the task you delegated.");
      expect(first.content).toContain(REPLY_TEXT);
      expect(first.content).not.toContain('Platform note');
      // Once the coordinator's wait has asked the child to wrap up (0301), its result says so.
      await query('UPDATE runtime.task SET wrap_up_requested_at = now() WHERE id = $1', [
        res.childTaskId,
      ]);
      const asked = await collect(input);
      expect(asked.content).toMatch(/^Platform note: @worker was asked to wrap up/);
      expect(asked.content).toContain(REPLY_TEXT);
      const rows = await query<Record<string, unknown>>(
        `SELECT kind, sender_agent_id, recipient_agent_id, thread_id, in_reply_to, sender_task_id, text
           FROM runtime.agent_message WHERE in_reply_to = $1`,
        [res.messageId],
      );
      expect(rows).toEqual([
        {
          ...{ kind: 'delegation_result', sender_agent_id: workerId, recipient_agent_id: leadId },
          ...{
            thread_id: parentThread,
            in_reply_to: res.messageId,
            sender_task_id: res.childTaskId,
          },
          text: REPLY_TEXT,
        },
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'a timed-out child asked to wrap up relays only its reply written after the request, read-only, as an error',
    async () => {
      const res = await prepare({ ...request, requestId: ulid() });
      if (res.status !== 'delegated') throw new Error('not delegated');
      const reply = { taskId: res.childTaskId, threadId: res.messageId, agentId: workerId };
      // Offsets are database time: the reply rows are placed around the request by the same clock.
      const put = (payload: object, offset: string) =>
        query(
          `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, $2, $3, 'agent.reply', $4, now() + $5::interval, $6, 'agent-worker', 'untrusted')`,
          [ulid(), workerId, res.childTaskId, JSON.stringify(payload), offset, userId],
        );
      const input = {
        ...{ userId, taskId: parentTaskId, senderAgentId: leadId, messageId: res.messageId },
        ...{ childTaskId: res.childTaskId, recipientAgentId: workerId },
        outcome: 'timed_out' as const,
      };
      const fixed = '@worker did not finish within 60 minutes; the task was cancelled';
      const fixedAsked = fixed.replace('; the', '; it was asked to wrap up first, then the');
      const count = async () =>
        (
          await query<{ n: string }>(
            'SELECT count(*) AS n FROM runtime.agent_message WHERE in_reply_to = $1',
            [res.messageId],
          )
        )[0]?.n;
      await put({ ...reply, text: 'ordinary answer before' }, '-1 minute');
      // Not asked: the fixed text, whatever replies exist.
      expect(await collect(input)).toEqual({ content: fixed, isError: true });
      await query('UPDATE runtime.task SET wrap_up_requested_at = now() WHERE id = $1', [
        res.childTaskId,
      ]);
      // Asked, but the only reply is from before the request: the fixed text.
      expect(await collect(input)).toEqual({ content: fixedAsked, isError: true });
      // Later rows: the newest matching reply counts; a room post, a side reply and another
      // task's reply never do.
      await put({ ...reply, text: 'older after request' }, '1 minute');
      await put(
        { ...reply, text: 'newest after request', taint: ['web'], origin: ORIGIN },
        '2 minutes',
      );
      await put({ ...reply, text: 'room post after', via: 'room_post' }, '3 minutes');
      const relayed = await collect(input);
      expect(relayed).toMatchObject({ isError: true, taint: ['web'], origin: ORIGIN });
      expect(relayed.content).toMatch(
        /^Platform note: @worker was asked to wrap up and was cancelled before it finished; its last reply follows\.\n/,
      );
      expect(relayed.content).toContain('newest after request');
      expect(relayed.content).not.toMatch(/older after request|ordinary answer before|room post/);
      expect(await collect(input)).toEqual(relayed);
      // Nothing was written: no delegation_result row for the cancelled task.
      expect(await count()).toBe('0');
    },
    TIMEOUT_MS,
  );
});
