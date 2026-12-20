import type { AgentMessageItem } from '@magnet/api-contract';
import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';
import { AGENT_A_ID, AGENT_B_ID, FIXED_TIME, fixtureId } from './ids.js';

const EXPIRES_IN_MINUTES = 45;
const FIXTURES = ['history-item.json', 'history-item-hostile.json'];
const MS_PER_MINUTE = 60_000;
const IDS_PER_PAIR = 2;

export type SeededAgentMessage = {
  fixture?: 'history-item.json' | 'history-item-hostile.json';
} & Partial<AgentMessageItem>;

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

export function replyTextFor(text: string): string {
  return `Echo: ${text}`;
}

function persistedSentId(n: number): string {
  return fixtureId('msg', IDS_PER_PAIR * n - 1);
}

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

export function recordMessage(body: unknown): void {
  if (!persistThreads || !isMessageBody(body)) return;
  persisted.push({
    threadId: body.threadId,
    agentId: body.targetAgentId ?? AGENT_A_ID,
    text: body.text,
    ...(body.attachments ? { attachments: body.attachments } : {}),
  });
}

export function setPersistThreads(on: boolean): void {
  persistThreads = on;
}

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

export function setThreadSeeded(on: boolean | 'full' | 'long'): void {
  seeded = on;
}

export function resetThread(): void {
  seeded = false;
  agentMessages = [];
  persistThreads = false;
  persisted = [];
}

export function setAgentMessages(items: SeededAgentMessage[]): void {
  agentMessages = items;
}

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

export const LONG_THREAD_ID = fixtureId('longthrd', 1);

const LONG_PAIRS = 20;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const LONG_DAYS_BACK = 2;
const PAIRS_PER_DAY = 7;
const REPLY_DELAY_MS = 20_000;

function longId(n: number, part: 0 | 1): string {
  return fixtureId('long', IDS_PER_PAIR * n + part);
}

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

export function getThreadEvents(threadId: string): unknown[] {
  const full = seeded === 'full' ? fullThreadEvents(threadId) : [];
  const long = seeded === 'long' && threadId === LONG_THREAD_ID ? longThreadEvents(threadId) : [];
  return [...full, ...long, ...persistedEvents(threadId), ...getThreadMessages(threadId)];
}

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

export interface TaskStreamEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
}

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
