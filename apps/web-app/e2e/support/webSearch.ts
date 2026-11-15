import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mockUrl } from '../mock/http';

const USERNAME = 'e2e-user';
const MOCK_URL = mockUrl();
/** The page beside the settings sidebar. */
export const SETTINGS_PAGE = '.settings-shell-page';

/**
 * Sets the mock's web search state (see e2e/mock/webSearch.ts).
 * @param request - Playwright request context.
 * @param data - { available?, connected?, toolEnabled?, legacy? }.
 */
export async function configureWebSearch(
  request: APIRequestContext,
  data: Record<string, unknown>,
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/web-search`, { data });
  expect(response.ok()).toBe(true);
}

/**
 * What the mock received for the web search key.
 * @param request - Playwright request context.
 * @returns saved keys, removal count and whether a key is stored now.
 */
export async function receivedWebSearch(request: APIRequestContext): Promise<{
  saved: string[];
  removals: number;
  connected: boolean;
}> {
  return (await request.get(`${MOCK_URL}/__mock/web-search`)).json();
}

/** Resets the mock before and after each test of the calling spec. */
export function resetWebSearchMock(): void {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
}

/**
 * Signs in and opens Settings from the account menu.
 * @param page - the Playwright page.
 * @returns the open settings page (the Account page).
 */
export async function openSettings(page: Page): Promise<Locator> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
  // On a phone the account menu sits in the agent drawer.
  const drawer = page.getByRole('button', { name: 'Open agent list' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
  const settingsPage = page.locator(SETTINGS_PAGE);
  await expect(settingsPage).toBeVisible();
  return settingsPage;
}

/**
 * Asserts the Account settings page opened in-app at the web search row: scrolled into view and highlighted.
 * @param page - the Playwright page.
 */
export async function expectWebSearchRowHighlighted(page: Page): Promise<void> {
  const row = page.locator(`${SETTINGS_PAGE} #web-search`);
  await expect(row).toHaveAttribute('data-highlighted', '');
  await expect(row).toBeInViewport();
}
