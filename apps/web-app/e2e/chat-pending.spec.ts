import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import { fixtureId } from './mock/ids';
import { taskCancelledEvent } from './mock/thread';
import {
  expectComposerEnabled,
  failEvent,
  live,
  open,
  start,
  type Harness,
} from './support/pending';

const THREAD_ROOT = '.thread';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const MIN_TARGET = 44;
const STILL_WORKING_MS = 15_000;
const STALLED_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const TWO = 2;
const THREE = 3;
const FOUR = 4;
const NO_WORKER = /@\S+ couldn't start\. The agent service may be down\./;
const PROVIDER = "The model provider didn't respond.";
const AUTH = "Magnet couldn't reach the model. Check the API key in Settings.";
const UNKNOWN = /Something went wrong and @\S+ stopped\./;
const NO_RESPONSE = /No response from @\S+\./;
const STILL_FAILING = 'Still failing. Try again later or check service status.';
const STOP = /^Stop @\S+$/;
const WORKING_STATUS = '.conversation .status';
const TASK_ID = fixtureId('task', 1);

/**
 * The running task's task.created (Stop is offered only once its id is known); waits until the
 * page applied it, which shows Send now, so a clock run after it starts from the event.
 */
async function created(page: Page, app: Harness): Promise<void> {
  app.push({
    id: 'created-stop',
    type: 'task.created',
    payload: { threadId: app.threadId(), taskId: TASK_ID },
  });
  await expect(page.getByRole('button', { name: 'Send now' })).toBeVisible();
}

test.describe('thinking and still working', () => {
  test('typing indicator is labelled, has Stop at once, then adds Still working after 15s', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    await expect(page.locator('.turn-streaming [role="img"]')).toHaveAttribute(
      'aria-label',
      /^@.+ is thinking…$/,
    );
    await expect(page.getByRole('button', { name: STOP })).toBeVisible();
    await expect(page.locator('.turn-streaming')).not.toContainText('Still working…');
    await expectNoSeriousViolations(page, THREAD_ROOT);
    await page.clock.runFor(STILL_WORKING_MS + 500);
    await expect(page.locator('.turn-streaming')).toContainText('Still working…');
    await expect(page.locator('.turn-streaming .turn-dots')).toBeVisible();
    await expect(page.locator('.turn-streaming [role="img"]')).toHaveAttribute(
      'aria-label',
      /^@.+ is thinking…$/,
    );
    await expect(page.getByRole('button', { name: STOP })).toBeVisible();
    await expect(page.locator(WORKING_STATUS)).toContainText('is working');
    await expect(live(page)).toHaveText('Still working…');
    await expectComposerEnabled(page);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });

  test('Stop asks the server to stop the task: Stopping…, then Stopped.', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    await page.clock.runFor(STILL_WORKING_MS + 500);
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    await page.getByRole('button', { name: STOP }).click();
    expect((await cancel).postDataJSON()).toEqual({ task_ids: [TASK_ID] });
    await expect(page.locator('.turn-streaming')).toContainText('Stopping…');
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toHaveCount(0);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    app.push(taskCancelledEvent(app.threadId(), TASK_ID));
    await expect(page.locator('.turn-streaming')).toHaveCount(0);
    await expect(page.locator(WORKING_STATUS)).not.toContainText('is working');
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toBeVisible();
    await expect(live(page)).toHaveText('Stopped.');
    await expectComposerEnabled(page);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    // A stalled timer never fires for a cancelled turn.
    await page.clock.runFor(STALLED_MS * TWO);
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    expect(app.posts).toHaveLength(1);
  });

  test('a reply ends the pending state', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    app.push({
      id: 'created-r',
      type: 'task.created',
      payload: { threadId: app.threadId(), taskId: 'task-9' },
    });
    app.push({
      id: 'r-1',
      type: 'agent.reply',
      occurred_at: '2026-03-04T09:15:00.000Z',
      payload: {
        threadId: app.threadId(),
        text: 'All done.',
        agentId: 'unknown-agent',
        taskId: 'task-9',
      },
    });
    await expect(page.locator('.turn-streaming')).toHaveCount(0);
    await expect(page.locator('.turn-agent .turn-bubble')).toContainText('All done.');
    await page.clock.runFor(STALLED_MS * TWO);
    await expect(page.locator('.turn-failure')).toHaveCount(0);
  });
});

test.describe('stalled', () => {
  test('60s without events turns the typing indicator into a stalled card', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    await page.clock.runFor(STALLED_MS + 500);
    const card = page.locator('.turn-failure .failure-card');
    await expect(card).toContainText(NO_RESPONSE);
    await expect(page.locator('.turn-streaming')).toHaveCount(0);
    await expect(page.locator(WORKING_STATUS)).not.toContainText('is working');
    await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Details' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Stop waiting' })).toBeVisible();
    await expectComposerEnabled(page);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });

  test('any stream event for the turn resets the clock', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await page.clock.runFor(STALLED_MS - 10_000);
    app.push({
      id: 'created-1',
      type: 'task.created',
      payload: { threadId: app.threadId(), taskId: 'task-9' },
    });
    await page.clock.runFor(STALLED_MS - 10_000);
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    await expect(page.locator('.turn-streaming')).toBeVisible();
    await page.clock.runFor(STALLED_MS);
    await expect(page.locator('.turn-failure')).toContainText(NO_RESPONSE);
  });

  test('Retry resends the same message once without a second user bubble', async ({ page }) => {
    const app = await open(page);
    await start(page, app, 'Please try');
    await page.clock.runFor(STALLED_MS + 500);
    await page.getByRole('button', { name: 'Retry' }).dblclick();
    await expect.poll(() => app.posts).toEqual(['Please try', 'Please try']);
    await expect(page.locator('.turn-user')).toHaveCount(1);
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    await expect(page.locator('.turn-streaming')).toBeVisible();
  });

  test('Stop waiting shows Stopping…, then Stopped. once the server cancelled the task', async ({
    page,
  }) => {
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    await page.clock.runFor(STALLED_MS + 500);
    const cancel = page.waitForRequest('**/v1/tasks:cancel');
    await page.getByRole('button', { name: 'Stop waiting' }).click();
    await cancel;
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    await expect(page.locator('.turn-streaming')).toContainText('Stopping…');
    app.push(taskCancelledEvent(app.threadId(), TASK_ID));
    await expect(page.locator('.turn-note', { hasText: 'Stopped.' })).toBeVisible();
  });
});

const CODES = [
  { code: 'no_worker', title: NO_WORKER },
  { code: 'provider', title: PROVIDER },
  { code: 'unknown', title: UNKNOWN },
  { code: undefined, title: UNKNOWN },
  { code: 'surprise', title: UNKNOWN },
] as const;

test.describe('failure cards', () => {
  for (const { code, title } of CODES) {
    test(`task.failed with code ${String(code)} shows the mapped card`, async ({ page }) => {
      const errors = collectPageErrors(page);
      const app = await open(page);
      await start(page, app);
      failEvent(app, code);
      const card = page.locator('.turn-failure .failure-card');
      await expect(card).toContainText(title);
      await expect(card).not.toContainText('raw backend text');
      await expect(page.locator('.thread')).not.toContainText(/Error:|Activity/);
      await expect(page.locator('.turn-streaming')).toHaveCount(0);
      await expect(page.locator('.turn-failure')).toHaveCount(1);
      await expect(card).not.toContainText('temporal');
      await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible();
      await expect(live(page)).toContainText(title);
      await expectComposerEnabled(page);
      await expectNoSeriousViolations(page, THREAD_ROOT);
      expect(errors).toEqual([]);
    });
  }

  test('auth failure links to Settings instead of Retry', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    failEvent(app, 'auth');
    const card = page.locator('.failure-card');
    await expect(card).toContainText(AUTH);
    await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(card.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', /settings/);
    await expectNoSeriousViolations(page, THREAD_ROOT);
  });

  test('Details expands inline with reason, time, id and the recorded message as plain text', async ({
    page,
  }) => {
    const app = await open(page);
    await start(page, app);
    failEvent(app, 'provider');
    const card = page.locator('.failure-card');
    const details = card.getByRole('button', { name: 'Details' });
    await expect(details).toHaveAttribute('aria-expanded', 'false');
    await details.click();
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    const panel = card.locator('.failure-details');
    await expect(panel).toContainText('provider');
    await expect(panel).toContainText('task-9');
    await expect(panel).toContainText('Time');
    const message = panel
      .locator('.failure-details-row')
      .filter({ hasText: 'Message' })
      .locator('dd');
    await expect(message).toHaveText('temporal: activity StartToClose timeout (raw)');
    await expect(message.locator('*')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Copy' })).toBeVisible();
    await expectNoSeriousViolations(page, THREAD_ROOT);
    await details.click();
    await expect(panel).toHaveCount(0);
  });

  test('Retry sends the same message once; after 3 failed retries the card says Still failing', async ({
    page,
  }) => {
    const app = await open(page);
    await start(page, app, 'Please try');
    failEvent(app, 'provider', 'f-0');
    for (let attempt = 1; attempt <= THREE; attempt += 1) {
      await expect(page.locator('.failure-card')).not.toContainText('Still failing');
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect.poll(() => app.posts.length).toBe(attempt + 1);
      await expect(page.locator('.turn-streaming')).toBeVisible();
      failEvent(app, 'provider', `f-${String(attempt)}`);
      await expect(page.locator('.turn-failure')).toHaveCount(1);
    }
    expect(app.posts).toEqual(Array<string>(FOUR).fill('Please try'));
    await expect(page.locator('.failure-card')).toContainText(STILL_FAILING);
    await expect(page.locator('.turn-user')).toHaveCount(1);
  });

  test('a failed Retry send re-enables Retry', async ({ page }) => {
    const app = await open(page);
    await start(page, app, 'Please try');
    failEvent(app, 'provider');
    app.failSends(true);
    const retry = page.getByRole('button', { name: 'Retry' });
    await retry.click();
    await expect.poll(() => app.posts.length).toBe(TWO);
    await expect(page.locator('.turn-user')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Retry' }).first()).toBeEnabled();
  });
});

test.describe('waiting on approval', () => {
  test('shows Waiting for your approval and pauses the timers', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await page.route('**/v1/approvals?*', (route) =>
      route.fulfill({
        json: {
          approvals: [
            {
              id: 'ap-1',
              taskId: 'task-9',
              agentId: 'unknown-agent',
              threadId: app.threadId(),
              action: { toolRef: 'email.send', destination: 'ops@example.com', arguments: {} },
              riskClass: 'write_irreversible',
              actionHash: 'hash',
              status: 'pending',
              expiresAt: new Date(Date.now() + ONE_HOUR_MS).toISOString(),
              decidedAt: null,
            },
          ],
          nextAfter: null,
        },
      }),
    );
    await start(page, app, 'Mail ops');
    app.push({
      id: 'appr-1',
      type: 'approval.requested',
      payload: { threadId: app.threadId() },
    });
    await expect(page.locator('.approval-pending')).toBeVisible();
    await expect(page.locator('.turn-streaming')).toContainText('Waiting for your approval.');
    await expect(live(page)).toHaveText('Waiting for your approval.');
    await page.clock.runFor(STALLED_MS * TWO);
    await expect(page.locator('.turn-streaming')).toContainText('Waiting for your approval.');
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    await expectComposerEnabled(page);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });
});

test.describe('live region', () => {
  test('one polite live region per thread', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await expect(live(page)).toHaveCount(1);
    await page.clock.runFor(STALLED_MS + 500);
    await expect(page.locator('.turn-failure')).toBeVisible();
    await expect(live(page)).toHaveCount(1);
    await expect(live(page)).toContainText(NO_RESPONSE);
  });

  test('cards are groups labelled by their title and take no focus', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    failEvent(app, 'no_worker');
    const group = page.getByRole('group', { name: NO_WORKER });
    await expect(group).toBeVisible();
    await expect(group.locator(':focus')).toHaveCount(0);
  });
});

test.describe('mobile', () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('failure card stacks 44px buttons and fits the screen', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    failEvent(app, 'provider');
    const card = page.locator('.failure-card');
    await expect(card).toBeVisible();
    const retry = await card.getByRole('button', { name: 'Retry' }).boundingBox();
    const details = await card.getByRole('button', { name: 'Details' }).boundingBox();
    expect(retry?.height ?? 0).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(details?.height ?? 0).toBeGreaterThanOrEqual(MIN_TARGET);
    expect((details?.y ?? 0) > (retry?.y ?? 0)).toBe(true);
    const overflow = await page.evaluate(() => {
      const el = document.scrollingElement;
      return el ? el.scrollWidth - el.clientWidth : 0;
    });
    expect(overflow).toBeLessThanOrEqual(0);
    await expectNoSeriousViolations(page, THREAD_ROOT);
  });

  test('Stop has a 44px hit area', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    await page.clock.runFor(STILL_WORKING_MS + 500);
    const box = await page.getByRole('button', { name: STOP }).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(MIN_TARGET);
  });
});

test.describe('reduced motion', () => {
  test.use({ colorScheme: 'dark' });

  test('typing dots do not animate', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const app = await open(page);
    await start(page, app);
    const name = await page
      .locator('.turn-dot')
      .first()
      .evaluate((el) => getComputedStyle(el).animationName);
    expect(name).toBe('none');
  });
});
