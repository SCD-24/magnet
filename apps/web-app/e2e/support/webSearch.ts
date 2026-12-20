import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mockUrl } from '../mock/http';
import { signIn } from './a11y';

const USERNAME = 'e2e-user';
const MOCK_URL = mockUrl();
export const SETTINGS_PAGE = '.settings-shell-page';

export async function configureWebSearch(
  request: APIRequestContext,
  data: Record<string, unknown>,
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/web-search`, { data });
  expect(response.ok()).toBe(true);
}

export async function receivedWebSearch(request: APIRequestContext): Promise<{
  saved: string[];
  removals: number;
  connected: boolean;
}> {
  return (await request.get(`${MOCK_URL}/__mock/web-search`)).json();
}

export function resetWebSearchMock(): void {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
}

export async function openSettings(page: Page): Promise<Locator> {
  await signIn(page);
  const drawer = page.getByRole('button', { name: 'Open agent list' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
  const settingsPage = page.locator(SETTINGS_PAGE);
  await expect(settingsPage).toBeVisible();
  return settingsPage;
}

export async function expectWebSearchRowHighlighted(page: Page): Promise<void> {
  const row = page.locator(`${SETTINGS_PAGE} #web-search`);
  await expect(row).toHaveAttribute('data-highlighted', '');
  await expect(row).toBeInViewport();
}
