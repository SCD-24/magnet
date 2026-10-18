import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signInWithStream } from './support/a11y';
import type { PushEvent } from './support/a11y';
import { AGENT_B_ID } from './mock/ids';
import {
  RECIPIENT_ID,
  SENDER_ID,
  openAgentMessageApp,
  type AgentMessageFixture,
} from './support/agent-messages';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
/** Chromium reports the host OS: Cmd on macOS, Ctrl elsewhere (Linux CI). */
const SHORTCUT = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';
const NARROW = { width: 390, height: 844 };
const ONE = 1;
const HANDOFF: AgentMessageFixture = {
  id: 'qs-msg',
  correlation: 'qs-1',
  hop: 0,
  from: SENDER_ID,
  to: RECIPIENT_ID,
  text: 'Please take over the release checklist.',
};

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents: 'two' } });
  expect(seeded.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const dialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Jump to' });
const input = (page: Page): Locator => page.getByRole('combobox', { name: 'Jump to' });

async function open(page: Page): Promise<PushEvent> {
  const push = await signInWithStream(page);
  await page.keyboard.press(SHORTCUT);
  await expect(dialog(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
  return push;
}

test('opens with the shortcut, filters and jumps to an agent with Enter', async ({ page }) => {
  const errors = collectPageErrors(page);
  await open(page);
  await expectNoSeriousViolations(page, '[data-quick-switcher]');
  await input(page).fill('sec');
  await expect(page.getByRole('option', { name: /@second-bot/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('.chat-header-name')).toContainText('second-bot');
  expect(errors).toEqual([]);
});

test('Escape closes the dialog and returns focus', async ({ page }) => {
  await signInWithStream(page);
  const trigger = page.getByRole('button', { name: 'Jump to…' });
  await trigger.focus();
  await page.keyboard.press(SHORTCUT);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('opens from the rail field and jumps to a room', async ({ page }) => {
  await signInWithStream(page);
  await page.getByRole('button', { name: 'Jump to…' }).click();
  await expect(dialog(page)).toBeVisible();
  await input(page).fill('launch');
  await expect(page.getByRole('option', { name: /Launch plan/ })).toHaveCount(ONE);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
});

test('shows unread status on a row', async ({ page }) => {
  const push = await signInWithStream(page);
  push({
    id: 'e2e-qs-reply',
    type: 'agent.reply',
    payload: { threadId: 'e2e-qs-thread', text: 'Done.', agentId: AGENT_B_ID },
  });
  await page.keyboard.press(SHORTCUT);
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByRole('option', { name: /@second-bot.*unread/ })).toBeVisible();
  await expect(page.locator('.qs-unread-dot')).toHaveCount(ONE);
});

test('shows working status on a row', async ({ page, request }) => {
  const app = await openAgentMessageApp(page, request);
  app.deliver([HANDOFF]);
  app.push({
    id: 'e2e-qs-task',
    type: 'task.created',
    payload: { taskId: 'e2e-qs-task-1', ownerAgentId: RECIPIENT_ID, threadId: app.threadId },
  });
  await page.keyboard.press(SHORTCUT);
  await expect(dialog(page)).toBeVisible();
  const row = page.getByRole('option', { name: /@second-bot.*Working for @triage-bot/ });
  await expect(row).toBeVisible();
  await expect(row.locator('.working-dot')).toHaveCount(ONE);
  await expectNoSeriousViolations(page, '[data-quick-switcher]');
});

test('shows a no-results message and offers to create an agent', async ({ page }) => {
  await open(page);
  await input(page).fill('zzzzqq');
  await expect(page.getByText('No results for “zzzzqq”')).toBeVisible();
  await expect(page.getByRole('option', { name: 'Create agent “zzzzqq”' })).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: NARROW });

  test('is a full-screen sheet with a Back button and no overflow', async ({ page }) => {
    await signInWithStream(page);
    await page.getByRole('button', { name: 'Open agent list' }).click();
    await page.getByRole('button', { name: 'Jump to…' }).click();
    await expect(dialog(page)).toBeVisible();
    await expectNoSeriousViolations(page, '[data-quick-switcher]');
    const overflow = await page.evaluate(
      () => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(dialog(page)).toHaveCount(0);
  });
});
