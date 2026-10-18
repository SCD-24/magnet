import type { AgentMessageItem } from '@magnet/api-contract';
import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';
import { AGENT_A_ID, AGENT_B_ID, FIXED_TIME, fixtureId } from './ids.js';

const EXPIRES_IN_MINUTES = 45;
const FIXTURES = ['history-item.json', 'history-item-hostile.json'];
const MS_PER_MINUTE = 60_000;

/** One seeded agent message: a fixture file with fields overridden (thread_id optional). */
export type SeededAgentMessage = {
  fixture?: 'history-item.json' | 'history-item-hostile.json';
} & Partial<AgentMessageItem>;

/** Id returned for every message posted to POST /v1/messages. */
export const MESSAGE_EVENT_ID = '01J0000000000000000000EVNT';

let seeded: boolean | 'full' = false;
let agentMessages: SeededAgentMessage[] = [];
let postedMessages: unknown[] = [];
let persistThreads = false;
let persisted: PersistedMessage[] = [];

interface PersistedMessage {
  threadId: string;
  agentId: string;
  text: string;
}

/** Text of the reply the mock stores for a persisted message. */
export function replyTextFor(text: string): string {
  return `Echo: ${text}`;
}

/** Id of the persisted agent reply to the nth persisted message (1-based). */
export function persistedReplyId(n: number): string {
  return fixtureId('reply', n);
}

function isMessageBody(
  body: unknown,
): body is { threadId: string; text: string; targetAgentId?: string } {
  if (typeof body !== 'object' || body === null) return false;
  const { threadId, text } = body as Record<string, unknown>;
  return typeof threadId === 'string' && typeof text === 'string';
}

/**
 * Records the body of one POST /v1/messages so a spec can count sends and Retry resends. With
 * persistThreads on, the message also becomes thread history together with a stored reply.
 * @param body - the parsed JSON body (undefined when it was not JSON).
 */
export function recordMessage(body: unknown): void {
  postedMessages.push(body);
  if (!persistThreads || !isMessageBody(body)) return;
  persisted.push({
    threadId: body.threadId,
    agentId: body.targetAgentId ?? AGENT_A_ID,
    text: body.text,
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
  const mine = persisted.filter((message) => message.agentId === agentId);
  const last = mine[mine.length - 1];
  if (last === undefined) return { threads: [] };
  const index = persisted.lastIndexOf(last) + 1;
  return {
    threads: [
      {
        thread_id: last.threadId,
        last_event_id: fixtureId('sent', index),
        last_activity_at: FIXED_TIME,
      },
    ],
  };
}

function persistedEvents(threadId: string): unknown[] {
  return persisted.flatMap((message, i) => {
    if (message.threadId !== threadId) return [];
    const payload = { threadId, agentId: message.agentId };
    return [
      {
        id: fixtureId('sent', i + 1),
        type: 'message.received',
        occurred_at: FIXED_TIME,
        payload: { ...payload, text: message.text, targetAgentId: message.agentId },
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

/** Bodies of every POST /v1/messages since the last reset, oldest first. */
export function getMessages(): unknown[] {
  return postedMessages;
}

/**
 * Turns the opt-in fixture thread on or off (POST /__mock/seed { thread }).
 * @param on - true lists the fixture approval on GET /v1/approvals; 'full' also serves the full
 * fixture thread history on GET /v1/threads/:id/events.
 */
export function setThreadSeeded(on: boolean | 'full'): void {
  seeded = on;
}

/** Clears the fixture thread and agent messages, restoring the empty approvals list. */
export function resetThread(): void {
  seeded = false;
  agentMessages = [];
  postedMessages = [];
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
      id: 'full-message-1',
      thread_id: threadId,
      sender_agent_id: AGENT_A_ID,
      recipient_agent_id: AGENT_B_ID,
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
  return [...full, ...persistedEvents(threadId), ...getThreadMessages(threadId)];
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
  if (!seeded) return [];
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
