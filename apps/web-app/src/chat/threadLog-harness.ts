import type { ApiEvent, ThreadItem } from '../api';

/** Prefix of the fixture ULIDs: a fixed time part, so ids sort in the order they are made. */
const ULID_PREFIX = '01JDQ6Z';
const ULID_LENGTH = 26;
const BASE_TIME = Date.parse('2026-01-02T03:04:05.000Z');
const SECOND_MS = 1000;

/** The 1:1 thread the recorded 1:1 log belongs to. */
export const ONE_TO_ONE = '01JDQ5T0000000000000000THR';
/** The room (its thread id is the room id) the recorded room log belongs to. */
export const ROOM = '01JDQ5T0000000000000000ROM';
const CHILD = '01JDQ5T0000000000000000CHD';

function ulid(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(ULID_LENGTH - prefix.length, '0')}`;
}

const task = (n: number): string => ulid('01JDQ6T', n);

type Draft = Omit<ApiEvent, 'id'> | Omit<ThreadItem, 'id'>;

/** Gives the drafts ascending event ids and times, as the event log records them. */
function recorded(drafts: Draft[]): ThreadItem[] {
  return drafts.map((draft, i) => {
    const id = ulid(ULID_PREFIX, i + 1);
    const at = new Date(BASE_TIME + i * SECOND_MS).toISOString();
    if (draft.type === 'agent_message') return { ...draft, id, created_at: at } as ThreadItem;
    return { ...draft, id, occurred_at: at } as ThreadItem;
  });
}

function taskEvent(type: string, threadId: string, taskId: string, extra = {}): Draft {
  return { type, task_id: taskId, payload: { taskId, threadId, ...extra } };
}

function said(threadId: string, text: string): Draft {
  return { type: 'message.received', payload: { threadId, text, targetAgentId: 'A1' } };
}

function replied(threadId: string, taskId: string, agentId: string, text: string): Draft {
  return taskEvent('agent.reply', threadId, taskId, { agentId, text });
}

function created(threadId: string, taskId: string, ownerAgentId: string, extra = {}): Draft {
  return taskEvent('task.created', threadId, taskId, { ownerAgentId, ...extra });
}

const lesson = (threadId: string, taskId: string, servedId: string): Draft =>
  taskEvent('brain.lesson_served', threadId, taskId, {
    ...{ agentId: 'A1', lessonId: 'L1', servedId, stage: 'before_call' },
    ...{ title: 'Check the lockfile', workedCount: 3 },
  });

const judgeBlock = (taskId: string): Draft => ({
  type: 'policy.decision',
  task_id: taskId,
  payload: {
    ...{ request_id: 'q1', tool_ref: 'shell@1:run', outcome: 'block', stage: 'judge' },
    judge_reason: 'Deletes the backups',
  },
});

const tool = (type: string, taskId: string, requestId: string, extra = {}): Draft =>
  taskEvent(type, ONE_TO_ONE, taskId, { requestId, toolRef: 'shell@1:run', ...extra });

const message = (over: Record<string, unknown>): Draft => ({
  type: 'agent_message',
  ...{ thread_id: ONE_TO_ONE, sender_agent_id: 'A1', recipient_agent_id: 'A2' },
  ...{ correlation_id: 'K1', hop: 1, text: 'please review' },
  ...over,
});

/** A 1:1 log: lesson, judge block, tools, feedback, failure, cancel, delegation chain, open task. */
export const ONE_TO_ONE_LOG: ThreadItem[] = recorded([
  said(ONE_TO_ONE, 'hi'),
  created(ONE_TO_ONE, task(1), 'A1'),
  lesson(ONE_TO_ONE, task(1), 'S1'),
  tool('tool.started', task(1), 'q1'),
  judgeBlock(task(1)),
  tool('tool.outcome', task(1), 'q1', { status: 'blocked' }),
  replied(ONE_TO_ONE, task(1), 'A1', 'could not run it'),
  taskEvent('task.completed', ONE_TO_ONE, task(1)),
  taskEvent('task.feedback', ONE_TO_ONE, task(1), { agentId: 'A1', verdict: 'up' }),
  said(ONE_TO_ONE, 'again'),
  created(ONE_TO_ONE, task(2), 'A1'),
  taskEvent('task.failed', ONE_TO_ONE, task(2), { code: 'provider', error: 'x' }),
  said(ONE_TO_ONE, 'third'),
  created(ONE_TO_ONE, task(3), 'A1'),
  taskEvent('task.cancelled', ONE_TO_ONE, task(3)),
  said(ONE_TO_ONE, 'delegate it'),
  created(ONE_TO_ONE, task(4), 'A1', { correlationId: 'K1' }),
  message({ hop: 0, kind: 'delegation', thread_id: CHILD, sender_thread_id: ONE_TO_ONE }),
  message({ kind: 'delegation_result', sender_agent_id: 'A2', recipient_agent_id: 'A1' }),
  replied(ONE_TO_ONE, task(4), 'A1', 'it is reviewed'),
  taskEvent('task.completed', ONE_TO_ONE, task(4)),
  said(ONE_TO_ONE, 'still going?'),
  created(ONE_TO_ONE, task(5), 'A1'),
  tool('tool.started', task(5), 'q5'),
  lesson(ONE_TO_ONE, task(5), 'S5'),
]);

function paused(recipientAgentId: string, heldAgentIds: string[]): Draft {
  return {
    type: 'agent.message.dropped',
    agent_id: 'A1',
    task_id: task(11),
    payload: {
      ...{ reason: 'hop_limit', stage: 'delivery', senderAgentId: 'A1', recipientAgentId },
      ...{ senderTaskId: task(11), hop: 3, limit: 3, threadId: ROOM, correlationId: 'K2' },
      heldAgentIds,
    },
  };
}

const roomEvent = (type: string, extra = {}): Draft => ({
  type,
  payload: { roomId: ROOM, threadId: ROOM, ...extra },
});

/** A room log: wake cap, two woken agents, handoff, pause and resume, notes, open task. */
export const ROOM_LOG: ThreadItem[] = recorded([
  said(ROOM, '@atlas @borea go'),
  roomEvent('room.wake_capped', { droppedAgentIds: ['A3'], limit: 2 }),
  created(ROOM, task(11), 'A1', { correlationId: 'K2' }),
  created(ROOM, task(12), 'A2', { correlationId: 'K2' }),
  message({ thread_id: ROOM, room_id: ROOM, correlation_id: 'K2', text: 'over to you' }),
  paused('A2', ['A1']),
  paused('A1', []),
  replied(ROOM, task(11), 'A1', 'my part is done'),
  taskEvent('task.completed', ROOM, task(11)),
  roomEvent('room.pause_resumed', { correlationId: 'K2', skippedAgentIds: [] }),
  roomEvent('room.mention_ignored', { agentId: 'A9', handle: '@zed' }),
  replied(ROOM, task(12), 'A2', 'mine too'),
  taskEvent('task.completed', ROOM, task(12)),
  roomEvent('room.lead_changed', { leadAgentId: 'A2' }),
  said(ROOM, 'next'),
  roomEvent('room.no_target'),
  created(ROOM, task(13), 'A1'),
]);
