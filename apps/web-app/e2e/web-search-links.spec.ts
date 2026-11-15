import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { openReplyApp, sendAndReply } from './support/markdown';
import {
  configureWebSearch,
  expectWebSearchRowHighlighted,
  resetWebSearchMock,
} from './support/webSearch';

const PANEL_NAME = '@triage-bot details';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
/** The exact line an agent without a web search key replies with (agent-worker prompt-context). */
const NO_KEY_REPLY =
  "I can't search the web yet. [Add a search key in Settings](/settings#web-search).";

resetWebSearchMock();

/** Marks the page so a full reload (which would drop the mark) can be detected. */
async function markPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { e2eMark?: boolean }).e2eMark = true;
  });
}

async function stillSamePage(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { e2eMark?: boolean }).e2eMark === true);
}

/** Opens the agent panel (a side panel, or a sheet dialog on a phone) and clicks Add key. */
async function clickAddKey(page: Page, role: 'complementary' | 'dialog'): Promise<void> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole(role, { name: PANEL_NAME });
  await expect(panel.getByRole('heading', { name: 'Web search' })).toBeVisible();
  await expect(panel).toContainText('Web search is off');
  const addKey = panel.getByRole('link', { name: 'Add key' });
  await expect(addKey).toHaveAttribute('href', '/settings#web-search');
  await markPage(page);
  await addKey.click();
}

test('Add key opens the Account settings page at the highlighted web search row', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  await configureWebSearch(request, { available: true, toolEnabled: true });
  await signIn(page);
  await clickAddKey(page, 'complementary');
  await expectWebSearchRowHighlighted(page);
  await expect(page).toHaveURL(/\/settings\/account#web-search$/);
  expect(await stillSamePage(page)).toBe(true);
  expect(errors).toEqual([]);
});

test('no Add key prompt once the user has a key, or when search is unavailable', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true, toolEnabled: true, connected: true });
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel.getByRole('region', { name: 'Usage, last 30 days' })).toBeVisible();
  await expect(panel.getByText('Web search is off')).toHaveCount(0);
  await configureWebSearch(request, { available: false });
  await page.reload();
  await page.locator('.chat-header-toggle').click();
  await expect(panel.getByRole('region', { name: 'Usage, last 30 days' })).toBeVisible();
  await expect(panel.getByText('Web search is off')).toHaveCount(0);
});

test('the chat link in the no-key reply opens the in-app settings page at the highlighted row', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  await configureWebSearch(request, { available: true });
  await sendAndReply(page, await openReplyApp(page), NO_KEY_REPLY);
  const bubble = page.locator('.turn-agent:not(.turn-streaming) .turn-bubble');
  await expect(bubble).toHaveText("I can't search the web yet. Add a search key in Settings.");
  const link = bubble.getByRole('link', { name: 'Add a search key in Settings' });
  await expect(link).toHaveAttribute('href', '/settings#web-search');
  await expect(link).not.toHaveAttribute('target', '_blank');
  await markPage(page);
  await link.click();
  await expectWebSearchRowHighlighted(page);
  await expect(page).toHaveURL(/\/settings\/account#web-search$/);
  expect(await stillSamePage(page)).toBe(true);
  expect(errors).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('Add key scrolls the settings page down to the highlighted row', async ({
    page,
    request,
  }) => {
    await configureWebSearch(request, { available: true, toolEnabled: true });
    await signIn(page);
    await clickAddKey(page, 'dialog');
    await expectWebSearchRowHighlighted(page);
  });
});
