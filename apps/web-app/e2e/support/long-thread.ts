import { expect, type Locator, type Page } from '@playwright/test';
import { AGENT_A_ID, fixtureId } from '../mock/ids';
import type { PushEvent } from './a11y';
import { openApp } from './visual';

export const LONG_THREAD_ID = fixtureId('longthrd', 1);

export const PIN_PX = 48;

const REPLY_AT = '2026-03-04T09:31:00.000Z';

export function threadRegion(page: Page): Locator {
  return page.getByRole('region', { name: 'Chat history' });
}

export async function distanceFromBottom(region: Locator): Promise<number> {
  return region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

export async function scrollTo(region: Locator, top: number): Promise<void> {
  await region.evaluate((el, value) => {
    el.scrollTop = value;
  }, top);
}

export async function openLongThread(
  page: Page,
  request: Parameters<typeof openApp>[1],
): Promise<PushEvent> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.setFixedTime('2026-03-04T09:30:00.000Z');
  const push = await openApp(page, request, { thread: 'long' });
  await expect(threadRegion(page).locator('.turn-user').first()).toBeAttached();
  return push;
}

export function pushReply(push: PushEvent, n: number): void {
  push({
    id: `live-reply-${String(n)}`,
    type: 'agent.reply',
    occurred_at: REPLY_AT,
    payload: {
      threadId: LONG_THREAD_ID,
      text: `Live reply ${String(n)}`,
      agentId: AGENT_A_ID,
      taskId: `live-task-${String(n)}`,
    },
  });
}
