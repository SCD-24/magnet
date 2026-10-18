import type { Page } from '@playwright/test';
import { AGENT_A_ID } from '../mock/ids';
import { signInWithStream, type PushEvent } from './a11y';

const FENCE = '```';
const REPLY_AT = '2026-03-04T09:15:00.000Z';

/** A reply that uses every markdown element the renderer supports, plus an unsafe link and an image. */
export const FORMATTED_REPLY = [
  '# Release plan',
  '## Steps',
  'Read the [docs](https://example.com/docs) and [bad link](javascript:alert(1)) first.',
  '',
  '- one',
  '  - nested',
  '- [x] done task',
  '- [ ] open task',
  '',
  '**bold** *italic* ~~strike~~ and `inline`',
  '',
  '> quoted',
  '',
  '| Name | Value |',
  '| --- | --- |',
  '| a | b |',
  '',
  `${FENCE}ts`,
  'const a = 1;',
  `${FENCE}`,
  '',
  `${FENCE}`,
  'plain block',
  `${FENCE}`,
].join('\n');

/** A reply with a link followed by one fenced block, for tab-order and copy specs. */
export const CODE_REPLY = `See [the docs](https://example.com/docs), then run:\n${FENCE}sh\nnpm test\nnpm run lint\n${FENCE}`;

/** Exact text of the block in CODE_REPLY. */
export const CODE_REPLY_BLOCK = 'npm test\nnpm run lint';

/** The chat opened with a stubbed POST /v1/messages and a controllable stream. */
export interface ReplyApp {
  push: PushEvent;
  /** Id of the thread the last message started. */
  threadId: () => string;
  /** Sends a message from the composer. */
  send: (text: string) => Promise<void>;
  /** Delivers an agent reply to the thread. */
  reply: (id: string, text: string) => void;
}

/**
 * Opens the app with POST /v1/messages answered 202 and returns helpers to send and reply.
 * @param page - the Playwright page.
 * @returns the harness.
 */
export async function openReplyApp(page: Page): Promise<ReplyApp> {
  let threadId = '';
  await page.route('**/v1/messages', async (route) => {
    threadId = (route.request().postDataJSON() as { threadId: string }).threadId;
    await route.fulfill({ status: 202, json: { eventId: `ev-${threadId}` } });
  });
  const push = await signInWithStream(page);
  return {
    push,
    threadId: () => threadId,
    send: async (text) => {
      const box = page.getByRole('textbox', { name: 'Message' });
      await box.fill(text);
      await box.press('Enter');
    },
    reply: (id, text) => pushReply(push, threadId, id, text),
  };
}

/**
 * A task that starts and replies, as an agent run does: the pending row then clears, so the
 * thread's live region is free to announce Copied.
 */
function pushReply(push: PushEvent, threadId: string, id: string, text: string): void {
  const taskId = `task-${id}`;
  push({ id: `created-${id}`, type: 'task.created', payload: { threadId, taskId } });
  push({
    id,
    type: 'agent.reply',
    occurred_at: REPLY_AT,
    payload: { threadId, text, agentId: AGENT_A_ID, taskId },
  });
}

/**
 * Sends a message and delivers one reply to it, waiting until the reply is on screen.
 * @param page - the Playwright page.
 * @param app - the harness from openReplyApp.
 * @param text - the agent's reply (markdown source).
 */
export async function sendAndReply(page: Page, app: ReplyApp, text: string): Promise<void> {
  await app.send('Show me');
  await page.locator('.turn-user').first().waitFor();
  app.reply('reply-1', text);
  await page.locator('.turn-agent:not(.turn-streaming) .turn-bubble').first().waitFor();
}
