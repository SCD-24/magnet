import type { AgentMessageItem } from '@magnet/api-contract';
import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';
import { AGENT_A_ID, AGENT_B_ID, FIXED_TIME, fixtureId } from './ids.js';

const EXPIRES_IN_MINUTES = 45;
const FIXTURES = ['history-item.json', 'history-item-hostile.json'];
const MS_PER_MINUTE = 60_000;
/** History ids each exchange (a message and its reply) takes. */
const IDS_PER_PAIR = 2;

/** One seeded agent message: a fixture file with fields overridden (thread_id optional). */
export type SeededAgentMessage = {
  fixture?: 'history-item.json' | 'history-item-hostile.json';
} & Partial<AgentMessageItem>;

/** Id returned for every message posted to POST /v1/messages. */
export const MESSAGE_EVENT_ID = '01J0000000000000000000EVNT';

let seeded: boolean | 'full' | 'long' = false;
let agentMessages: SeededAgentMessage[] = [];
let persistThreads = false;
let persisted: PersistedMessage[] = [];

interface PersistedMessage {
  threadId: string;
  agentId: string;
  text: string;
  attachments?: unknown[];
}

/** Text of the reply the mock stores for a persisted message. */
export function replyTextFor(text: string): string {
  return `Echo: ${text}`;
}

/** Id of the nth persisted message (1-based); history ids ascend in time. */
function persistedSentId(n: number): string {
  return fixtureId('msg', IDS_PER_PAIR * n - 1);
}

/** Id of the persisted agent reply to the nth persisted message (1-based). */
export function persistedReplyId(n: number): string {
  return fixtureId('msg', IDS_PER_PAIR * n);
}

function isMessageBody(
  body: unknown,
): body is { threadId: string; text: string; targetAgentId?: string; attachments?: unknown[] } {
  if (typeof body !== 'object' || body === null) return false;
  const { threadId, text } = body as Record<string, unknown>;
  return typeof threadId === 'string' && typeof text === 'string';
}

/**
 * Handles one POST /v1/messages body. With persistThreads on, the message becomes thread history
 * together with a stored reply.
 * @param body - the parsed JSON body (undefined when it was not JSON).
 */
export function recordMessage(body: unknown): void {
  if (!persistThreads || !isMessageBody(body)) return;
  persisted.push({
    threadId: body.threadId,
    agentId: body.targetAgentId ?? AGENT_A_ID,
    text: body.text,
    ...(body.attachments ? { attachments: body.attachments } : {}),
  });
}

/**
 * Makes sent messages survive page reloads (POST /__mock/seed { persistThreads }): they are served
 * as thread history with a stored reply, and the agent's thread list names their thread. Off by
 * default, so no thread exists before a spec opts in.
 * @param on - true to persist sent messages.
 */
export function setPersistThreads(on: boolean): void {
  persistThreads = on;
}

/**
 * The body of GET /v1/agents/:id/threads: the latest persisted thread with that agent, if any.
 * @param agentId - agent named in the path.
 * @returns the thread list.
 */
export function getAgentThreads(agentId: string): { threads: unknown[] } {
  if (seeded === 'long' && agentId === AGENT_A_ID) return longThreadList();
  const mine = persisted.filter((message) => message.agentId === agentId);
  const last = mine[mine.length - 1];
  if (last === undefined) return { threads: [] };
  const index = persisted.lastIndexOf(last) + 1;
  return {
    threads: [
      {
        thread_id: last.threadId,
        last_event_id: persistedSentId(index),
        last_activity_at: FIXED_TIME,
      },
    ],
  };
}

function persistedEvents(threadId: string): unknown[] {
  return persisted.flatMap((message, i) => {
    if (message.threadId !== threadId) return [];
    const payload = { threadId, agentId: message.agentId };
    const files = message.attachments ? { attachments: message.attachments } : {};
    return [
      {
        id: persistedSentId(i + 1),
        type: 'message.received',
        occurred_at: FIXED_TIME,
        payload: { ...payload, ...files, text: message.text, targetAgentId: message.agentId },
      },
      {
        id: persistedReplyId(i + 1),
        type: 'agent.reply',
        occurred_at: FIXED_TIME,
        payload: { ...payload, text: replyTextFor(message.text) },
      },
    ];
  });
}

/**
 * Turns the opt-in fixture thread on or off (POST /__mock/seed { thread }).
 * @param on - true lists the fixture approval on GET /v1/approvals; 'full' also serves the full
 * fixture thread history on GET /v1/threads/:id/events; 'long' makes a long three-day thread the
 * agent's latest thread, without the approval.
 */
export function setThreadSeeded(on: boolean | 'full' | 'long'): void {
  seeded = on;
}

/** Clears the fixture thread and agent messages, restoring the empty approvals list. */
export function resetThread(): void {
  seeded = false;
  agentMessages = [];
  persistThreads = false;
  persisted = [];
}

/**
 * Seeds the agent messages that thread history serves (POST /__mock/seed { agentMessages }).
 * @param items - the messages to serve; an empty list clears them.
 */
export function setAgentMessages(items: SeededAgentMessage[]): void {
  agentMessages = items;
}

/**
 * Whether a seed entry is an object whose fixture, if it names one, is a known fixture file.
 * @param item - the entry from the seed body.
 * @returns true when the entry can be served.
 */
export function isSeededAgentMessage(item: unknown): item is SeededAgentMessage {
  if (typeof item !== 'object' || item === null) return false;
  const { fixture } = item as { fixture?: unknown };
  return fixture === undefined || FIXTURES.some((name) => name === fixture);
}

const TURN_AT = '2026-03-04T09:01:00.000Z';
const REPLY_AT = '2026-03-04T09:01:20.000Z';
const MESSAGE_AT = '2026-03-04T09:02:00.000Z';
const FENCE = '```';
const FULL_DELEGATION =
  'Please review the failing checkout test and report back with a short summary of what broke, ' +
  'which commit introduced it, and whether a hotfix is needed before the release window closes ' +
  'this afternoon. Include the failing job link and any flaky retries you noticed.';

const FULL_REPLY = `Start with \`pnpm test\`, then run the rest:\n${FENCE}\npnpm lint\npnpm build\n${FENCE}\nI will report back.`;

/** Id of the thread the 'long' seed serves as the agent's latest thread. */
export const LONG_THREAD_ID = fixtureId('longthrd', 1);

const LONG_PAIRS = 20;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const LONG_DAYS_BACK = 2;
const PAIRS_PER_DAY = 7;
const REPLY_DELAY_MS = 20_000;

/** Id of the nth long-thread question (0) or answer (1); history ids ascend in time. */
function longId(n: number, part: 0 | 1): string {
  return fixtureId('long', IDS_PER_PAIR * n + part);
}

/** One question and its answer; the answer comes REPLY_DELAY_MS after the question. */
function longPair(threadId: string, n: number, askedAt: number): unknown[] {
  const payload = { threadId, agentId: AGENT_A_ID };
  const label = String(n);
  const asked = { ...payload, text: `Question ${label}: how is the rollout going?` };
  const answer = `Answer ${label}: the rollout is on track.\n\nStage ${label} finished and the checks are green.`;
  return [
    {
      id: longId(n, 0),
      type: 'message.received',
      occurred_at: new Date(askedAt).toISOString(),
      payload: { ...asked, targetAgentId: AGENT_A_ID },
    },
    {
      id: longId(n, 1),
      type: 'agent.reply',
      occurred_at: new Date(askedAt + REPLY_DELAY_MS).toISOString(),
      payload: { ...payload, text: answer, taskId: `long-task-${label}` },
    },
  ];
}

/**
 * About 40 events over three days ending at FIXED_TIME: the user asks, the agent answers, so the
 * history is far taller than any viewport and carries Today, Yesterday and an older day divider.
 * @param threadId - thread named in the path.
 * @returns the events, oldest first.
 */
function longThreadEvents(threadId: string): unknown[] {
  const first = Date.parse(FIXED_TIME) - LONG_DAYS_BACK * MS_PER_DAY;
  return Array.from({ length: LONG_PAIRS }, (_, i) => {
    const day = Math.floor(i / PAIRS_PER_DAY);
    return longPair(threadId, i + 1, first + day * MS_PER_DAY + (i % PAIRS_PER_DAY) * MS_PER_HOUR);
  }).flat();
}

function longThreadList(): { threads: unknown[] } {
  const last = longId(LONG_PAIRS, 1);
  return {
    threads: [{ thread_id: LONG_THREAD_ID, last_event_id: last, last_activity_at: FIXED_TIME }],
  };
}

/**
 * The history of the full fixture thread: an agent reply with inline code and a fenced code
 * block, a second reply by the same agent right after it, and an agent-to-agent message. The
 * pending approval (see getApprovals) completes the thread; the user's own message is not part of
 * history, so a spec sends it from the composer.
 * @param threadId - thread named in the path.
 * @returns the events, in the order the thread shows them.
 */
function fullThreadEvents(threadId: string): unknown[] {
  const reply = (id: string, at: string, text: string) => ({
    id,
    type: 'agent.reply',
    occurred_at: at,
    payload: { threadId, text, agentId: AGENT_A_ID, taskId: `${id}-task` },
  });
  return [
    reply('full-reply-1', TURN_AT, FULL_REPLY),
    reply('full-reply-2', REPLY_AT, 'Both steps passed on the first run.'),
    {
      type: 'agent_message',
      id: 'full-reply-3-message',
      thread_id: threadId,
      sender_thread_id: fixtureId('sendthrd', 1),
      sender_agent_id: AGENT_B_ID,
      recipient_agent_id: AGENT_A_ID,
      correlation_id: 'full-chain',
      hop: 0,
      text: FULL_DELEGATION,
      created_at: MESSAGE_AT,
    },
  ];
}

/**
 * Everything GET /v1/threads/:id/events serves: the full fixture thread once seeded with
 * { thread: 'full' }, then the seeded agent messages.
 * @param threadId - thread named in the path.
 * @returns the thread items.
 */
export function getThreadEvents(threadId: string): unknown[] {
  const full = seeded === 'full' ? fullThreadEvents(threadId) : [];
  const long = seeded === 'long' && threadId === LONG_THREAD_ID ? longThreadEvents(threadId) : [];
  return [...full, ...long, ...persistedEvents(threadId), ...getThreadMessages(threadId)];
}

/**
 * Agent messages served by GET /v1/threads/:id/events, in ascending id order. An entry without a
 * thread_id belongs to whichever thread is asked for; one with a thread_id only to that thread.
 * @param threadId - thread named in the path.
 * @returns the thread items.
 */
export function getThreadMessages(threadId: string): AgentMessageItem[] {
  return agentMessages
    .map(({ fixture, ...overrides }): AgentMessageItem => ({
      ...loadAgentMessagesFixture(fixture ?? 'history-item.json'),
      thread_id: threadId,
      ...overrides,
    }))
    .filter((message) => message.thread_id === threadId)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Approvals served by GET /v1/approvals: none by default, one pending fixture approval once the
 * fixture thread is seeded. The expiry is a fixed offset from FIXED_TIME, the instant the visual
 * specs freeze the page clock at, so the card always reads the same relative time.
 * @param agentId - id of the agent the approval belongs to.
 * @returns the approvals.
 */
export function getApprovals(agentId: string): unknown[] {
  if (!seeded || seeded === 'long') return [];
  return [
    {
      id: '01J0000000000000000000APPR',
      taskId: '01J0000000000000000000TASK',
      agentId,
      threadId: '01J0000000000000000000THRD',
      action: {
        toolRef: 'email.send',
        destination: 'ops@example.com',
        arguments: { subject: 'Weekly status', body: 'All systems nominal.' },
      },
      riskClass: 'write_irreversible',
      actionHash: 'sha256:fixture-action-hash',
      status: 'pending',
      expiresAt: new Date(
        Date.parse(FIXED_TIME) + EXPIRES_IN_MINUTES * MS_PER_MINUTE,
      ).toISOString(),
      decidedAt: null,
    },
  ];
}

/** One live event of a running task, as the stream delivers it. */
export interface TaskStreamEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
}

/**
 * The live events of one tool call of a task: tool.started, then its tool.outcome under the same
 * request id. Live only: thread history never serves them.
 * @param taskId - the running task.
 * @param n - index of the call, which makes the ids unique.
 * @param status - the outcome status: 'ok', 'error', 'blocked', 'denied' or 'expired'.
 * @param errorClass - optional error class carried on the outcome, e.g. 'not_run:control_held'.
 * @returns the started and outcome events.
 */
export function toolCallEvents(
  taskId: string,
  n: number,
  status = 'ok',
  errorClass?: string,
): TaskStreamEvent[] {
  const requestId = fixtureId('toolreq', n);
  const payload = { taskId, agentId: AGENT_A_ID, toolRef: 'shell@1:run', action: 'run', requestId };
  return [
    { id: fixtureId('toolstart', n), type: 'tool.started', payload },
    {
      id: fixtureId('toolout', n),
      type: 'tool.outcome',
      payload: { ...payload, status, ...(errorClass ? { errorClass } : {}) },
    },
  ];
}

/**
 * Thread history of a turn still in flight: the user's message and its task.created, with no
 * reply yet, so a reload shows the turn pending. Tool events are live only and never in history.
 * @param threadId - the thread.
 * @param taskId - the running task.
 * @param text - the user's message.
 * @returns the history items, oldest first.
 */
export function pendingTurnHistory(threadId: string, taskId: string, text: string): unknown[] {
  return [
    {
      id: fixtureId('pendsent', 1),
      type: 'message.received',
      occurred_at: FIXED_TIME,
      payload: { threadId, agentId: AGENT_A_ID, targetAgentId: AGENT_A_ID, text },
    },
    {
      id: fixtureId('pendtask', 1),
      type: 'task.created',
      occurred_at: FIXED_TIME,
      payload: { threadId, taskId, ownerAgentId: AGENT_A_ID },
    },
  ];
}

/**
 * The task.cancelled event the server emits once a cancel request stopped a task.
 * @param threadId - the task's thread (a room's id for a room task).
 * @param taskId - the cancelled task.
 * @param agentId - the task's owner.
 * @returns the stream event.
 */
export function taskCancelledEvent(
  threadId: string,
  taskId: string,
  agentId: string = AGENT_A_ID,
): TaskStreamEvent {
  return {
    id: `cancelled-${taskId}`,
    type: 'task.cancelled',
    payload: { taskId, agentId, threadId, reason: 'user' },
  };
}
