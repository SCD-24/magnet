import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import { fixtureId } from './mock/ids';
import { live, open, start, type Harness } from './support/pending';

const THREAD_ROOT = '.thread';
const STILL_WORKING_MS = 15_000;
const STALLED_MS = 60_000;
const TWO = 2;
const THREE = 3;
const MS_PER_MINUTE = 60_000;
const NO_RESPONSE = /No response from @\S+\./;
const TASK_ID = fixtureId('task', 1);
const RETRY_DELAY_MS = 30_000;
const RETRYING = {
  kind: 'retrying',
  attempt: TWO,
  maxAttempts: 6,
  reason: 'stalled',
} as const;
const RETRY_TEXT = "The model provider isn't responding. Retrying, attempt 2 of 6…";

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

test.describe('live model status', () => {
  /** Starts a turn whose task exists and has just reported a retrying step with a backoff. */
  async function backingOff(page: Page): Promise<Harness> {
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    app.alive(TASK_ID, { ...RETRYING, delayMs: RETRY_DELAY_MS });
    await expect(page.locator('.turn-streaming')).toContainText(RETRY_TEXT);
    return app;
  }

  test('a retrying alive frame shows the retry text with attempt N of M', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    app.alive(TASK_ID, RETRYING);
    await expect(page.locator('.turn-streaming')).toContainText(RETRY_TEXT);
    await expect(page.locator('.turn-streaming')).not.toContainText('Still working…');
    await expect(live(page)).toHaveText(RETRY_TEXT);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });

  test('a retry backoff delays the stalled card by delayMs', async ({ page }) => {
    await backingOff(page);
    await page.clock.runFor(STALLED_MS + 500);
    await expect(page.locator('.turn-failure')).toHaveCount(0);
    await expect(page.locator('.turn-streaming')).toContainText(RETRY_TEXT);
    await page.clock.runFor(RETRY_DELAY_MS);
    await expect(page.locator('.turn-failure .failure-card')).toContainText(NO_RESPONSE);
  });

  test('a slow alive frame shows the waiting text', async ({ page }) => {
    const app = await open(page);
    await start(page, app);
    await created(page, app);
    app.alive(TASK_ID, { kind: 'slow', waitingMs: THREE * MS_PER_MINUTE });
    await expect(page.locator('.turn-streaming')).toContainText(
      'Waiting on the model provider, 3 min',
    );
    await expect(live(page)).toHaveText('Waiting on the model provider.');
    await expectNoSeriousViolations(page, THREAD_ROOT);
  });

  test('a plain alive frame afterwards returns to Still working…', async ({ page }) => {
    const app = await backingOff(page);
    app.alive(TASK_ID);
    await expect(page.locator('.turn-streaming')).not.toContainText(RETRY_TEXT);
    await page.clock.runFor(STILL_WORKING_MS + 500);
    await expect(page.locator('.turn-streaming')).toContainText('Still working…');
    await expect(page.locator('.turn-streaming')).not.toContainText(RETRY_TEXT);
  });
});
