import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { signInWithStream, type PushEvent } from './a11y';
import { MOCK_URL } from './visual';

export const SENDER_ID = '01J0000000000000000000AGNT';
export const RECIPIENT_ID = 'agent-2';
export const SENDER = '@triage-bot';
export const RECIPIENT = '@second-bot';

export const ROOT_TEXT =
  'Please review the failing checkout test and report back with a short summary of what broke, ' +
  'which commit introduced it, and whether a hotfix is needed before the release window closes ' +
  'this afternoon. Include the failing job link and any flaky retries you noticed. Start with the ' +
  'most recent run on the main branch and compare it against the last run that passed, so we can ' +
  'see exactly which change moved the result. If the failure only appears on one browser or one ' +
  'operating system, say so plainly, and note whether the same step also fails when it is run on ' +
  'its own. Please also check whether the payment sandbox was slow or unavailable during those ' +
  'runs, because a timeout there would look very similar to a real regression in the checkout ' +
  'flow. If you find a likely cause, describe the smallest fix you would make and who should ' +
  'review it. If you cannot find one, list what you tried and what you would try next, so the ' +
  'next person does not repeat the same steps. Keep the summary free of jargon where you can, ' +
  'since the release manager will read it before the meeting and needs a clear answer about ' +
  'whether the release should go ahead as planned or wait for a fix.';
export const HANDOFF_TEXT = 'Forwarding the release checklist to you.';

const BASE_TIME = Date.parse('2026-03-04T09:00:00.000Z');

export interface AgentMessageFixture {
  id: string;
  correlation: string;
  hop: number;
  from: string;
  to: string;
  text: string;
  minutes?: number;
  kind?: 'message' | 'delegation' | 'delegation_result';
  in_reply_to?: string;
  room?: boolean;
}

export function item(threadId: string, m: AgentMessageFixture) {
  const MINUTE = 60_000;
  const fromViewed = m.kind === 'delegation' && !m.room && m.from === SENDER_ID;
  return {
    type: 'agent_message',
    id: m.id,
    thread_id: fromViewed ? `thread-${m.id}` : threadId,
    ...(fromViewed ? { sender_thread_id: threadId } : {}),
    sender_agent_id: m.from,
    recipient_agent_id: m.to,
    correlation_id: m.correlation,
    hop: m.hop,
    text: m.text,
    ...(m.kind ? { kind: m.kind } : {}),
    ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}),
    ...(m.room ? { room_id: threadId } : {}),
    created_at: new Date(BASE_TIME + (m.minutes ?? 0) * MINUTE).toISOString(),
  };
}

const REPLY_COUNT = 3;
const ONE = 1;

function reply(n: number): AgentMessageFixture {
  return {
    id: `msg-0${String(n + ONE)}`,
    correlation: 'chain-1',
    hop: 1,
    in_reply_to: 'msg-01',
    from: RECIPIENT_ID,
    to: SENDER_ID,
    text: `Reply number ${String(n)} from second-bot.`,
    minutes: n,
  };
}

export function chainFixture(): AgentMessageFixture[] {
  const forward = { from: SENDER_ID, to: RECIPIENT_ID };
  return [
    {
      id: 'msg-01',
      correlation: 'chain-1',
      hop: 0,
      kind: 'delegation',
      ...forward,
      text: ROOT_TEXT,
    },
    ...Array.from({ length: REPLY_COUNT }, (_, index) => reply(index + 1)),
    {
      id: 'msg-05',
      correlation: 'chain-2',
      hop: 1,
      room: true,
      ...forward,
      text: HANDOFF_TEXT,
      minutes: 10,
    },
  ];
}

export interface AgentMessageApp {
  deliver: (messages: AgentMessageFixture[]) => void;
  history: (messages: AgentMessageFixture[]) => unknown[];
  push: PushEvent;
  threadId: string;
}

async function startThread(page: Page): Promise<string> {
  let threadId = '';
  await page.route('**/v1/messages', async (route) => {
    threadId = (route.request().postDataJSON() as { threadId: string }).threadId;
    await route.fulfill({ status: 202, json: { eventId: 'ev-1' } });
  });
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill('Check the checkout test');
  await box.press('Enter');
  await expect.poll(() => threadId).not.toBe('');
  await expect(page.locator('.turn-user')).toHaveCount(1);
  return threadId;
}

export async function openAgentMessageApp(
  page: Page,
  request: APIRequestContext,
): Promise<AgentMessageApp> {
  expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seeded.ok()).toBe(true);
  const push: PushEvent = await signInWithStream(page);
  const threadId = await startThread(page);
  const deliver = (messages: AgentMessageFixture[]): void => {
    for (const message of messages) {
      push(item(threadId, message) as unknown as Parameters<PushEvent>[0]);
    }
  };
  const history = (messages: AgentMessageFixture[]): unknown[] =>
    messages.map((message) => item(threadId, message));
  return { deliver, history, push, threadId };
}
