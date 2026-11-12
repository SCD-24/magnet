import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
} from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import {
  createGuardStub,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { StreamFrame } from './agent-message-e2e-platform-harness.js';
import { startCoreFlow } from './core-flow-e2e-harness.js';
import type { CoreFlow } from './core-flow-e2e-harness.js';
import type { TaskRow } from './core-flow-e2e-rooms-harness.js';
import type { E2EUser } from '../platform-api/model-e2e-harness.js';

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

const payloadOf = (frame: StreamFrame): Record<string, unknown> =>
  (frame.event?.['payload'] ?? {}) as Record<string, unknown>;

const isType =
  (type: string, threadId: string) =>
  (frame: StreamFrame): boolean =>
    frame.event?.type === type && payloadOf(frame)['threadId'] === threadId;

/*
 * Two agents in one room hand a conversation back and forth on the real stack (#325): the room
 * reply router wakes the mentioned member (hop + 1, same correlation) until the hop limit, then
 * records one `agent.message.dropped` (hop_limit) event in the room's thread, which the stream
 * delivers to the web-app (its reducer shows "Agents paused after 3 handoffs. Reply to continue.").
 * Run with the manifest-derived env (agent messaging off) and with a Policy Guard stand-in, both
 * with the hop limit pinned to HOP_LIMIT in place of the manifest's AGENT_MESSAGE_MAX_HOPS.
 */
const HANDOFF_TIMEOUT_MS = 30_000;
const HOP_LIMIT = 3;

const VARIANTS = [
  { name: 'manifest env (no guard)', withGuard: false },
  { name: 'stub guard', withGuard: true },
] as const;

(DATABASE_URL && temporalEnabled ? describe : describe.skip).each(VARIANTS)(
  'two-agent room handoff, $name',
  ({ withGuard }) => {
    let flow: CoreFlow;

    beforeAll(async () => {
      flow = await startCoreFlow({
        maxHops: HOP_LIMIT,
        ...(withGuard ? { guard: createGuardStub() } : {}),
      });
    }, SERVER_TIMEOUT_MS);

    afterAll(async () => {
      // beforeAll can fail (e.g. waiting for the stack lock) and leave nothing to close.
      await (flow as CoreFlow | undefined)?.close();
    }, SERVER_TIMEOUT_MS);

    const newAgent = async (user: E2EUser): Promise<AgentJson> => {
      const handle = `qa-${ulid().slice(-10).toLowerCase()}`;
      const res = await flow.api(user, 'POST', '/v1/agents', { handle, role: 'qa' });
      expect(res.status).toBe(HTTP_CREATED);
      return (await res.json()) as AgentJson;
    };

    const setup = async (extraAgents = 0) => {
      flow.e2e.reset();
      flow.guard?.reset();
      const user = await flow.e2e.signIn();
      const key = await flow.e2e.connectKey(user, 'openrouter', `sk-or-${ulid()}`);
      expect(key.status).toBe(HTTP_OK);
      const [a, b] = [await newAgent(user), await newAgent(user)] as [AgentJson, AgentJson];
      const extra = await Promise.all(Array.from({ length: extraAgents }, () => newAgent(user)));
      const roomId = await flow.createRoom(user, [a.id, b.id, ...extra.map((e) => e.id)]);
      const stream = await flow.openStream(user);
      return { user, a, b, c: extra[0] as AgentJson, roomId, stream };
    };

    const say = async (user: E2EUser, roomId: string, text: string): Promise<void> => {
      const res = await flow.send(user, { text, threadId: roomId });
      expect(res.status).toBe(HTTP_ACCEPTED);
    };

    const correlationOf = (user: E2EUser, taskId: string): Promise<string> =>
      flow.asRole('platform_api_reader', user.userId, async (c) => {
        const res = await c.query<{ correlation_id: string }>(
          'SELECT correlation_id FROM runtime.task WHERE id = $1',
          [taskId],
        );
        return String(res.rows[0]?.correlation_id);
      });

    const createdThreadsOf = (user: E2EUser, taskIds: string[]): Promise<string[]> =>
      flow.asRole('platform_api_reader', user.userId, async (c) => {
        const res = await c.query<{ thread: string }>(
          `SELECT payload ->> 'threadId' AS thread FROM event_log.event
           WHERE type = $1 AND task_id = ANY($2) ORDER BY task_id`,
          [EVENT_TYPES.taskCreated, taskIds],
        );
        return res.rows.map((r) => r.thread);
      });

    const replyFrom =
      (roomId: string, text: string) =>
      (frame: StreamFrame): boolean =>
        isType(EVENT_TYPES.agentReply, roomId)(frame) && payloadOf(frame)['text'] === text;

    const allDone = async (user: E2EUser, correlationId: string, n: number): Promise<TaskRow[]> =>
      waitFor(
        async () => {
          const tasks = await flow.tasksOf(user, correlationId);
          return tasks.length === n && tasks.every((t) => t.status === 'done') ? tasks : undefined;
        },
        { what: `${String(n)} done tasks`, timeoutMs: HANDOFF_TIMEOUT_MS },
      );

    it(
      'wakes only the mentioned member once, attributed to the user',
      async () => {
        const { user, a, roomId, stream } = await setup();
        flow.e2e.provider.script('openrouter', { text: STUB_REPLY });
        await say(user, roomId, `${a.handle} hi`);

        const reply = await stream.waitForFrame(replyFrom(roomId, STUB_REPLY), FRAME_TIMEOUT_MS);
        expect(reply.event?.['agent_id']).toBe(a.id);
        const correlationId = await correlationOf(user, String(payloadOf(reply)['taskId']));
        const tasks = await allDone(user, correlationId, 1);
        expect(tasks.map((t) => [t.owner_agent_id, t.hop, t.requested_by])).toEqual([
          [a.id, 0, 'user'],
        ]);
        expect(await flow.droppedOf(user, roomId)).toEqual([]);
        expect(flow.e2e.provider.calls('openrouter', 'generate')).toHaveLength(1);
        stream.close();
      },
      TEST_MS,
    );

    it(
      'hands the conversation back and forth to the hop limit, then pauses once and resets',
      async () => {
        const { user, a, b, roomId, stream } = await setup();
        flow.e2e.provider.script(
          'openrouter',
          { text: `${b.handle} your turn (1)` },
          { text: `${a.handle} your turn (2)` },
          { text: `${b.handle} your turn (3)` },
          { text: `${a.handle} your turn (4)` },
        );
        await say(user, roomId, `${a.handle} start`);

        const paused = await stream.waitForFrame(
          isType(EVENT_TYPES.agentMessageDropped, roomId),
          HANDOFF_TIMEOUT_MS,
        );
        const first = stream.frames.find(isType(EVENT_TYPES.agentReply, roomId));
        const correlationId = await correlationOf(
          user,
          String(payloadOf(first as StreamFrame)['taskId']),
        );
        const tasks = await allDone(user, correlationId, HOP_LIMIT + 1);
        expect(tasks.map((t) => [t.owner_agent_id, t.hop, t.requested_by])).toEqual([
          [a.id, 0, 'user'],
          [b.id, 1, `agent:${a.id}`],
          [a.id, 2, `agent:${b.id}`],
          [b.id, 3, `agent:${a.id}`],
        ]);
        const replies = stream.frames.filter(isType(EVENT_TYPES.agentReply, roomId));
        expect(replies.map((f) => f.event?.['agent_id'])).toEqual([a.id, b.id, a.id, b.id]);
        expect(flow.e2e.provider.calls('openrouter', 'generate')).toHaveLength(HOP_LIMIT + 1);

        // The pause: exactly one hop_limit drop, in the room's thread, with what the web-app shows.
        const dropped = await flow.droppedOf(user, roomId);
        expect(dropped.map((d) => [d.reason, d.hop, d.limit, d.threadId])).toEqual([
          ['hop_limit', HOP_LIMIT + 1, HOP_LIMIT, roomId],
        ]);
        expect(payloadOf(paused)).toMatchObject({
          reason: 'hop_limit',
          limit: HOP_LIMIT,
          threadId: roomId,
        });

        // The next user message starts a fresh conversation at hop 0.
        flow.e2e.provider.script('openrouter', { text: 'fresh start' });
        await say(user, roomId, `${a.handle} again`);
        const again = await stream.waitForFrame(replyFrom(roomId, 'fresh start'), FRAME_TIMEOUT_MS);
        const next = await correlationOf(user, String(payloadOf(again)['taskId']));
        expect(next).not.toBe(correlationId);
        const fresh = await allDone(user, next, 1);
        expect(fresh.map((t) => [t.owner_agent_id, t.hop, t.requested_by])).toEqual([
          [a.id, 0, 'user'],
        ]);
        expect(await flow.droppedOf(user, roomId)).toHaveLength(1);
        stream.close();
      },
      TEST_MS,
    );

    if (withGuard) {
      it(
        'refuses send_agent_message from a room task: nobody is woken, the guard is never asked',
        async () => {
          const { user, a, b, roomId, stream } = await setup();
          const args = { recipient: b.handle, text: 'please take a look' };
          flow.e2e.provider.script(
            'openrouter',
            {
              toolCall: {
                id: 'call_room',
                name: 'send_agent_message',
                arguments: JSON.stringify(args),
              },
            },
            { text: STUB_REPLY },
          );
          await say(user, roomId, `${a.handle} please ask your teammate`);

          await stream.waitForFrame(replyFrom(roomId, STUB_REPLY), HANDOFF_TIMEOUT_MS);
          const first = stream.frames.find(isType(EVENT_TYPES.taskCreated, roomId));
          const correlationId = await correlationOf(
            user,
            String(payloadOf(first as StreamFrame)['taskId']),
          );
          const tasks = await allDone(user, correlationId, 1);
          expect(tasks.map((t) => [t.owner_agent_id, t.hop])).toEqual([[a.id, 0]]);
          expect(flow.guard?.callCount).toBe(0);
          expect(flow.e2e.provider.calls('openrouter', 'generate')).toHaveLength(2);
          expect(await flow.droppedOf(user, roomId)).toEqual([]);
          stream.close();
        },
        TEST_MS,
      );

      it(
        'a three-agent chain proposes each hop from a task of one chain whose task.created names the room',
        async () => {
          // The Guard stand-in cannot run the room-chain approval logic (that is the Rust Guard's:
          // services/policy-guard/src/store/room_chain.rs), so this proves what the Guard derives
          // the chain and room from: every hop's proposing task shares one correlation id, every
          // task's task.created event names the room, and a new user message starts a new chain.
          const { user, a, b, c, roomId, stream } = await setup(1);
          flow.e2e.provider.script(
            'openrouter',
            { text: `${b.handle} your turn (1)` },
            { text: `${c.handle} your turn (2)` },
            { text: 'done (3)' },
            { text: `${b.handle} again (4)` },
            { text: 'done (5)' },
          );
          await say(user, roomId, `${a.handle} start`);
          const first = await stream.waitForFrame(
            isType(EVENT_TYPES.taskCreated, roomId),
            HANDOFF_TIMEOUT_MS,
          );
          const correlationId = await correlationOf(user, String(payloadOf(first)['taskId']));
          const tasks = await allDone(user, correlationId, 3);
          expect(tasks.map((t) => [t.owner_agent_id, t.hop])).toEqual([
            [a.id, 0],
            [b.id, 1],
            [c.id, 2],
          ]);
          const threads = await createdThreadsOf(
            user,
            tasks.map((t) => t.id),
          );
          expect(threads).toEqual([roomId, roomId, roomId]);

          // Exactly one proposal per wake hop, from the previous hop's task, to the woken member.
          const proposed = flow.guard?.calls ?? [];
          expect(proposed.map((p) => [p.taskId, p.destination])).toEqual([
            [tasks[0]?.id, `agent:${b.id}`],
            [tasks[1]?.id, `agent:${c.id}`],
          ]);
          expect(flow.guard?.asked).toEqual([]);

          // A new user message is a new chain: its own correlation and its own single proposal.
          await say(user, roomId, `${a.handle} again`);
          const next = await waitFor(
            async () => {
              const created = stream.frames.filter(isType(EVENT_TYPES.taskCreated, roomId));
              const id =
                created[3] === undefined ? undefined : String(payloadOf(created[3])['taskId']);
              return id === undefined ? undefined : correlationOf(user, id);
            },
            { what: 'second chain task', timeoutMs: HANDOFF_TIMEOUT_MS },
          );
          expect(next).not.toBe(correlationId);
          const second = await allDone(user, next, 2);
          expect(second.map((t) => [t.owner_agent_id, t.hop])).toEqual([
            [a.id, 0],
            [b.id, 1],
          ]);
          expect(flow.guard?.callCount).toBe(2 + 1);
          expect(flow.guard?.calls[2]?.taskId).toBe(second[0]?.id);
          expect(await flow.droppedOf(user, roomId)).toEqual([]);
          stream.close();
        },
        TEST_MS,
      );
    }
  },
);
