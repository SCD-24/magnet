import { expect, type Page } from '@playwright/test';
import { fixtureId } from '../mock/ids';
import { taskCancelledEvent } from '../mock/thread';
import type { PushEvent } from './a11y';
import { sendMessage } from './visual';

interface Ctx {
  push: PushEvent;
}

const STILL_WORKING_MS = 15_500;
const STALLED_MS = 60_500;
const PENDING_TASK_NUMBER = 4;
const PENDING_TASK = fixtureId('task', PENDING_TASK_NUMBER);

export function installClock(page: Page): Promise<void> {
  return page.clock.install({ time: new Date('2026-03-04T09:15:00.000Z') });
}

async function startPending(page: Page, { push }: Ctx): Promise<string> {
  const threadId = await sendMessage(page, 'Summarise this week.');
  push({ id: 'pend-task', type: 'task.created', payload: { threadId, taskId: PENDING_TASK } });
  await expect(page.locator('.turn-streaming')).toBeVisible();
  return threadId;
}

export async function showStillWorking(page: Page, ctx: Ctx): Promise<string> {
  const threadId = await startPending(page, ctx);
  await page.clock.runFor(STILL_WORKING_MS);
  await expect(page.getByRole('button', { name: 'Stop @triage-bot' })).toBeVisible();
  return threadId;
}

export async function showStalled(page: Page, ctx: Ctx): Promise<void> {
  await startPending(page, ctx);
  await page.clock.runFor(STALLED_MS);
  await expect(page.locator('.turn-failure')).toBeVisible();
}

export async function showCancelled(page: Page, ctx: Ctx): Promise<void> {
  const threadId = await showStillWorking(page, ctx);
  await page.getByRole('button', { name: 'Stop @triage-bot' }).click();
  await expect(page.locator('.turn-streaming').getByRole('status')).toHaveText('Stopping…');
  ctx.push(taskCancelledEvent(threadId, PENDING_TASK));
  await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toBeVisible();
}

export function failWith(code: string, details = false) {
  return async (page: Page, ctx: Ctx): Promise<void> => {
    const threadId = await startPending(page, ctx);
    ctx.push({
      id: `pend-failed-${code}`,
      type: 'task.failed',
      occurred_at: '2026-03-04T09:15:00.000Z',
      payload: { threadId, taskId: PENDING_TASK, code, error: 'raw backend text' },
    });
    await expect(page.locator('.turn-failure')).toBeVisible();
    if (details) await page.getByRole('button', { name: 'Details', exact: true }).click();
  };
}

export const PENDING_SCREENS = [
  {
    name: 'thread-still-working',
    before: installClock,
    show: async (page: Page, ctx: Ctx): Promise<void> => {
      await showStillWorking(page, ctx);
    },
  },
  { name: 'thread-stalled', before: installClock, show: showStalled },
  { name: 'thread-cancelled', before: installClock, show: showCancelled },
  { name: 'thread-failure-no-worker', before: installClock, show: failWith('no_worker') },
  { name: 'thread-failure-provider', before: installClock, show: failWith('provider', true) },
  { name: 'thread-failure-auth', before: installClock, show: failWith('auth') },
];
