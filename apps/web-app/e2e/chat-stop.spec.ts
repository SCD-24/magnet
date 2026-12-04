import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { AGENT_A_ID, AGENT_B_ID, fixtureId } from './mock/ids';
import { taskCancelledEvent, toolCallEvents } from './mock/thread';
import {
  expectNoSeriousViolations,
  resubscribed,
  signInWithStream,
  type PushEvent,
} from './support/a11y';
import { open, send, start, type Harness } from './support/pending';
import { MOCK_URL } from './support/visual';

const THREAD_ROOT = '.thread';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const LAUNCH_ID = 'e2e-room-launch';
const RUNNING = fixtureId('task', 1);
const QUEUED = fixtureId('task', 2);
const FRESH = fixtureId('task', 3);
const SHOTS = fileURLToPath(new URL('../test-results/stop/', import.meta.url));
const SEND_NOW_HELP = 'Stops what the agent is doing and sends this now';

function created(app: Harness, taskId: string): void {
  app.push({
    id: `created-${taskId}`,
    type: 'task.created',
    payload: { threadId: app.threadId(), taskId },
  });
}

/** The running task is known once Send now shows; a clock run after it starts from the event. */
async function running(page: Page, app: Harness): Promise<void> {
  created(app, RUNNING);
  await expect(page.getByRole('button', { name: 'Send now' })).toBeVisible();
}

/** The queued task, known once its first tool line shows (Send now already shows). */
async function queued(page: Page, app: Harness): Promise<void> {
  created(app, QUEUED);
  app.push(toolCallEvents(QUEUED, 1)[0]);
  await expect(page.locator('.tool-progress-item')).toHaveText('Command — running');
}

/** Saves a screenshot of the page at desktop width and at 390px. */
async function shoot(page: Page, name: string): Promise<void> {
  await page.setViewportSize(DESKTOP_VIEWPORT);
  await page.screenshot({ path: `${SHOTS}${name}-desktop.png` });
  await page.setViewportSize(MOBILE_VIEWPORT);
  await page.screenshot({ path: `${SHOTS}${name}-390.png` });
  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(0);
  await page.setViewportSize(DESKTOP_VIEWPORT);
}

test.describe('1:1 Stop', () => {
  test('Stop on a running task shows Stopping…, then Stopped.', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await running(page, app);
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    await page.getByRole('button', { name: 'Stop @triage-bot' }).click();
    expect((await cancel).postDataJSON()).toEqual({ task_ids: [RUNNING] });
    await expect(page.locator('.turn-streaming').getByRole('status')).toHaveText('Stopping…');
    await expectNoSeriousViolations(page, THREAD_ROOT);
    await shoot(page, 'stopping');
    app.push(taskCancelledEvent(app.threadId(), RUNNING));
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toBeVisible();
    await expect(page.locator('.turn-streaming')).toHaveCount(0);
    await shoot(page, 'stopped');
  });
});

test.describe('Send now', () => {
  test('stops the running and the queued message, then the new one gets its reply', async ({
    page,
  }) => {
    const app = await open(page);
    await start(page, app, 'First');
    await running(page, app);
    await send(page, 'Second');
    await queued(page, app);
    const now = page.getByRole('button', { name: 'Send now' });
    await expect(now).toHaveAttribute('title', SEND_NOW_HELP);
    await page.getByRole('textbox', { name: 'Message' }).fill('Do this instead');
    await expectNoSeriousViolations(page, '.composer');
    await shoot(page, 'send-now');
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    await page.getByRole('textbox', { name: 'Message' }).press('Control+Enter');
    expect((await cancel).postDataJSON()).toEqual({ task_ids: [RUNNING, QUEUED] });
    await expect.poll(() => app.posts).toEqual(['First', 'Second', 'Do this instead']);
    app.push(taskCancelledEvent(app.threadId(), RUNNING));
    app.push(taskCancelledEvent(app.threadId(), QUEUED));
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toHaveCount(2);
    await expect(page.locator('.turn-user')).toHaveCount(3);
    await expect(page.locator('.turn-error')).toHaveCount(0);
    created(app, FRESH);
    app.push({
      id: 'reply-fresh',
      type: 'agent.reply',
      payload: { threadId: app.threadId(), taskId: FRESH, agentId: AGENT_A_ID, text: 'On it.' },
    });
    await expect(page.locator('.turn-agent .turn-bubble')).toContainText('On it.');
    await expect(now).toHaveCount(0);
  });
});

/** Opens the seeded room with its lead (triage) and the second agent both working. */
async function openWorkingRoom(page: Page): Promise<PushEvent> {
  await page.clock.install();
  const push = await signInWithStream(page);
  const room = page.getByRole('list', { name: 'Rooms' });
  await resubscribed(page, () => room.getByRole('button', { name: /Launch plan/ }).click());
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  for (const [taskId, owner] of [
    [RUNNING, AGENT_A_ID],
    [QUEUED, AGENT_B_ID],
  ]) {
    push({
      id: `room-created-${taskId}`,
      type: 'task.created',
      payload: { threadId: LAUNCH_ID, taskId, ownerAgentId: owner },
    });
  }
  await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toBeVisible();
  return push;
}

test.describe('room Stop and Send now', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
    const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
    expect(seeded.ok()).toBe(true);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('stops one agent and leaves the other working', async ({ page }) => {
    const push = await openWorkingRoom(page);
    const triage = page.locator('.turn-streaming').filter({
      has: page.getByRole('img', { name: '@triage-bot is thinking…' }),
    });
    await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toBeVisible();
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    await triage.getByRole('button', { name: 'Stop @triage-bot' }).click();
    expect((await cancel).postDataJSON()).toEqual({ task_ids: [RUNNING] });
    await expect(triage.getByRole('status')).toHaveText('Stopping…');
    push(taskCancelledEvent(LAUNCH_ID, RUNNING));
    await expect(triage).toHaveCount(0);
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toBeVisible();
    await expect(page.getByRole('img', { name: '@second-bot is thinking…' })).toBeVisible();
  });

  test('Send now stops only the member the message wakes, then posts', async ({ page }) => {
    const order: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST') order.push(path);
    });
    await openWorkingRoom(page);
    const box = page.getByRole('textbox', { name: 'Message' });
    await box.fill('@second-bot do this instead');
    await expectNoSeriousViolations(page, '.composer');
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    const post = page.waitForRequest('**/v1/messages');
    await box.press('Control+Enter');
    expect((await cancel).postDataJSON()).toEqual({ task_ids: [QUEUED] });
    expect((await post).postDataJSON()).toMatchObject({ text: '@second-bot do this instead' });
    expect(order.filter((p) => /tasks:cancel|messages/.test(p))).toEqual([
      '/v1/tasks:cancel',
      '/v1/messages',
    ]);
    await expect(box).toHaveValue('');
  });
});
