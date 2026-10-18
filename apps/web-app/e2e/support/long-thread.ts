import { expect, type Locator, type Page } from '@playwright/test';
import { AGENT_A_ID, fixtureId } from '../mock/ids';
import type { PushEvent } from './a11y';
import { openApp } from './visual';

/** Id of the thread the mock's 'long' seed serves (see mock/thread.ts). */
export const LONG_THREAD_ID = fixtureId('longthrd', 1);

/** Pixels from the bottom within which the thread counts as following the latest message. */
export const PIN_PX = 48;

const REPLY_AT = '2026-03-04T09:31:00.000Z';

/** The scroll region of the thread. */
export function threadRegion(page: Page): Locator {
  return page.getByRole('region', { name: 'Chat history' });
}

/**
 * Distance in px between the end of the content and the bottom of the visible area.
 * @param region - the thread's scroll region.
 * @returns 0 when scrolled all the way down.
 */
export async function distanceFromBottom(region: Locator): Promise<number> {
  return region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

/**
 * Scrolls the region by setting its offset, as a user dragging the scrollbar would.
 * @param region - the thread's scroll region.
 * @param top - the new scrollTop.
 */
export async function scrollTo(region: Locator, top: number): Promise<void> {
  await region.evaluate((el, value) => {
    el.scrollTop = value;
  }, top);
}

/**
 * Opens the app on the long three-day thread with the page clock frozen and animations off.
 * @param page - the Playwright page.
 * @param request - request context used for the mock control routes.
 * @returns a function that delivers an event on the live stream.
 */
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

/**
 * Delivers one agent reply on the long thread.
 * @param push - delivers an event on the live stream.
 * @param n - sequence number; the text reads "Live reply n".
 */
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
