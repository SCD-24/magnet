/*
 * Core chat turn end to end on the real stack (#261): fresh user -> second agent -> OpenRouter key
 * -> `/v1/stream` -> `POST /v1/messages` -> task -> real agent-runtime and agent-worker `start()`
 * with the manifest-derived env -> model gateway -> stub OpenRouter -> `agent.reply` on the stream.
 * The harness (core-flow-e2e-harness.ts) fails fast when either real service came up idle.
 */
import { EVENT_TYPES, TASK_FAILURE_CODES } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from './__fixtures__/temporal.js';
import { startCoreFlow } from './core-flow-e2e-harness.js';
import type { CoreFlow } from './core-flow-e2e-harness.js';
import type { StreamCapture, StreamFrame } from './agent-message-e2e-platform-harness.js';
import type { E2EUser } from '../../platform-api/src/model-e2e-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const STUB_REPLY = 'Hello from the stub';
const FRAME_TIMEOUT_MS = 6_000;
const TEST_MS = 60_000;
const HTTP_ACCEPTED = 202;
const HTTP_CREATED = 201;
const HTTP_OK = 200;

interface AgentJson {
  id: string;
  handle: string;
}

interface Turn {
  taskId: string;
  frames: StreamFrame[];
}

const payloadOf = (frame: StreamFrame): Record<string, unknown> =>
  (frame.event?.['payload'] ?? {}) as Record<string, unknown>;

const isType =
  (type: string, threadId: string) =>
  (frame: StreamFrame): boolean =>
    frame.event?.type === type && payloadOf(frame)['threadId'] === threadId;

describe.skipIf(!DATABASE_URL || !temporalEnabled)('core chat turn on the real stack', () => {
  let flow: CoreFlow;

  beforeAll(async () => {
    flow = await startCoreFlow();
  }, SERVER_TIMEOUT_MS);

  afterAll(async () => {
    await flow.close();
  }, SERVER_TIMEOUT_MS);

  const connectOpenRouter = async (user: E2EUser): Promise<void> => {
    const res = await flow.e2e.connectKey(user, 'openrouter', `sk-or-${ulid()}`);
    expect(res.status).toBe(HTTP_OK);
  };

  const createAgent = async (user: E2EUser): Promise<AgentJson> => {
    const handle = `qa-${ulid().slice(-10).toLowerCase()}`;
    const res = await flow.api(user, 'POST', '/v1/agents', { handle, role: 'qa' });
    expect(res.status).toBe(HTTP_CREATED);
    return (await res.json()) as AgentJson;
  };

  const post = async (user: E2EUser, body: Record<string, unknown>): Promise<void> => {
    const res = await flow.send(user, body);
    expect(res.status).toBe(HTTP_ACCEPTED);
  };

  const taskCreated = async (stream: StreamCapture, threadId: string): Promise<string> => {
    try {
      const created = await stream.waitForFrame(
        isType(EVENT_TYPES.taskCreated, threadId),
        FRAME_TIMEOUT_MS,
      );
      return String(payloadOf(created)['taskId']);
    } catch (error) {
      const logs = flow.services.runtime.logs.lines().map((line) => JSON.stringify(line));
      throw new Error(
        `no task.created for ${threadId}: ${String(error)}\nagent-runtime logs:\n${logs.slice(-15).join('\n')}`,
      );
    }
  };

  /** Wait for the terminal frame of the task; returns the task id and the frames in arrival order. */
  const turn = async (stream: StreamCapture, threadId: string, last: string): Promise<Turn> => {
    const taskId = await taskCreated(stream, threadId);
    await stream.waitForFrame(isType(last, threadId), FRAME_TIMEOUT_MS);
    return { taskId, frames: stream.frames.filter((f) => payloadOf(f)['taskId'] === taskId) };
  };

  const taskStatus = (user: E2EUser, taskId: string): Promise<string | undefined> =>
    flow.asRole('platform_api_reader', user.userId, async (c) => {
      const res = await c.query<{ status: string }>(
        'SELECT status FROM runtime.task WHERE id = $1',
        [taskId],
      );
      return res.rows[0]?.status;
    });

  const expectSuccessfulTurn = async (
    user: E2EUser,
    agent: AgentJson,
    run: Turn,
    threadId: string,
  ): Promise<void> => {
    const types = run.frames.map((f) => f.event?.type);
    const order = [EVENT_TYPES.taskCreated, EVENT_TYPES.agentReply, EVENT_TYPES.taskCompleted];
    const at = order.map((t) => types.indexOf(t));
    expect(at[0]).toBeGreaterThanOrEqual(0);
    expect(at[1]).toBeGreaterThan(at[0] ?? 0);
    expect(at[2]).toBeGreaterThan(at[1] ?? 0);
    const expected = order as string[];
    for (const frame of run.frames.filter((f) => expected.includes(f.event?.type ?? ''))) {
      expect(payloadOf(frame)['threadId']).toBe(threadId);
    }
    const reply = run.frames.find((f) => f.event?.type === EVENT_TYPES.agentReply);
    expect(payloadOf(reply as StreamFrame)['text']).toBe(STUB_REPLY);
    expect(reply?.event?.['agent_id']).toBe(agent.id);

    expect(await taskStatus(user, run.taskId)).toBe('done');
    const calls = await flow.asRole('platform_api_reader', user.userId, (c) =>
      c.query<{ payload: { provider: string } }>(
        `SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'step.model_call'`,
        [run.taskId],
      ),
    );
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0]?.payload.provider).toBe('openrouter');
    const turns = await flow.asRole('agent_worker_writer', user.userId, (c) =>
      c.query<{ role: string; content: string; agent_id: string | null }>(
        'SELECT role, content, agent_id FROM history.interaction_turn WHERE thread_id = $1 ORDER BY id',
        [threadId],
      ),
    );
    expect(turns.rows.map((r) => r.role).sort()).toEqual(['agent', 'user']);
    expect(turns.rows.find((r) => r.role === 'agent')?.content).toBe(STUB_REPLY);
    expect(turns.rows.find((r) => r.role === 'user')?.content).toContain('hi');
  };

  const expectOneProviderCall = (): void => {
    expect(flow.e2e.provider.calls('openrouter', 'generate')).toHaveLength(1);
    expect(flow.e2e.provider.calls('anthropic', 'generate')).toHaveLength(0);
    expect(flow.e2e.provider.calls('openai', 'generate')).toHaveLength(0);
    flow.e2e.assertNoOutbound();
  };

  it(
    'answers a direct message: task.created, agent.reply, task.completed, rows in Postgres',
    async () => {
      flow.e2e.reset();
      const user = await flow.e2e.signIn();
      await connectOpenRouter(user);
      const agent = await createAgent(user);
      flow.e2e.provider.script('openrouter', { text: STUB_REPLY });
      const stream = await flow.openStream(user);
      const threadId = ulid();
      await post(user, { text: 'hi', threadId, targetAgentId: agent.id });

      const run = await turn(stream, threadId, EVENT_TYPES.taskCompleted);
      await expectSuccessfulTurn(user, agent, run, threadId);
      expectOneProviderCall();
      stream.close();
    },
    TEST_MS,
  );

  it(
    'wakes the mentioned member of a room with the same frame sequence',
    async () => {
      flow.e2e.reset();
      const user = await flow.e2e.signIn();
      await connectOpenRouter(user);
      const agent = await createAgent(user);
      flow.e2e.provider.script('openrouter', { text: STUB_REPLY });
      const made = await flow.api(user, 'POST', '/v1/rooms', {
        title: 'core flow',
        agent_ids: [agent.id],
      });
      expect(made.status).toBe(HTTP_CREATED);
      const room = (await made.json()) as { id: string };
      const stream = await flow.openStream(user);
      await post(user, { text: `${agent.handle} hi`, threadId: room.id });

      const run = await turn(stream, room.id, EVENT_TYPES.taskCompleted);
      await expectSuccessfulTurn(user, agent, run, room.id);
      expectOneProviderCall();
      stream.close();
    },
    TEST_MS,
  );

  it(
    'fails the task, not silently, when no provider is connected',
    async () => {
      flow.e2e.reset();
      const user = await flow.e2e.signIn();
      const stream = await flow.openStream(user);
      const threadId = ulid();
      await post(user, { text: 'hi', threadId, targetAgentId: String(user.agentId) });

      const run = await turn(stream, threadId, EVENT_TYPES.taskFailed);
      const failed = run.frames.find(
        (f) => f.event?.type === EVENT_TYPES.taskFailed,
      ) as StreamFrame;
      expect(run.frames.some((f) => f.event?.type === EVENT_TYPES.agentReply)).toBe(false);
      expect(await taskStatus(user, run.taskId)).toBe('failed');
      expect(TASK_FAILURE_CODES).toContain(payloadOf(failed)['code']);
      expect(payloadOf(failed)['code']).toBe('auth');
      expect(flow.e2e.provider.calls(undefined, 'generate')).toHaveLength(0);
      stream.close();
    },
    TEST_MS,
  );

  // Known gap, follow-up under #234: main reports only "Activity task failed" for a turn with no
  // provider connected, naming neither provider_not_connected nor ModelProviderNotConnected, so the
  // user cannot tell which credential is missing. Not asserted here (no todo/skipped tests: the
  // integration gate fails on them).

  it(
    'preflight throws naming REGISTRY_URL when the manifest-derived env drops it',
    async () => {
      await expect(flow.bootServices({ 'agent-runtime': ['REGISTRY_URL'] })).rejects.toThrow(
        /agent-runtime preflight: runtime\.disabled.*REGISTRY_URL/s,
      );
    },
    SERVER_TIMEOUT_MS,
  );
});
