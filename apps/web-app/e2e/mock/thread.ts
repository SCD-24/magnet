import type { AgentMessageItem } from '@magnet/api-contract';
import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';

const EXPIRES_IN_MINUTES = 45;
const FIXTURES = ['history-item.json', 'history-item-hostile.json'];
const MS_PER_MINUTE = 60_000;

/** One seeded agent message: a fixture file with fields overridden (thread_id optional). */
export type SeededAgentMessage = {
  fixture?: 'history-item.json' | 'history-item-hostile.json';
} & Partial<AgentMessageItem>;

/** Id returned for every message posted to POST /v1/messages. */
export const MESSAGE_EVENT_ID = '01J0000000000000000000EVNT';

let seeded = false;
let agentMessages: SeededAgentMessage[] = [];

/**
 * Turns the opt-in fixture thread on or off (POST /__mock/seed { thread }).
 * @param on - whether GET /v1/approvals lists the fixture approval.
 */
export function setThreadSeeded(on: boolean): void {
  seeded = on;
}

/** Clears the fixture thread and agent messages, restoring the empty approvals list. */
export function resetThread(): void {
  seeded = false;
  agentMessages = [];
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
 * fixture thread is seeded. The expiry is relative to the request so the card always reads the
 * same relative time.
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
      expiresAt: new Date(Date.now() + EXPIRES_IN_MINUTES * MS_PER_MINUTE).toISOString(),
      decidedAt: null,
    },
  ];
}
