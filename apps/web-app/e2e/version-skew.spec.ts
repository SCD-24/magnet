import { expect, test, type Page } from '@playwright/test';
import { E2E_APP_BUILT_AT } from './mock/build';

const BANNER_TEXT = "Magnet's server is out of date, so some features may not work.";
const UNSUPPORTED_TEXT = "Your server doesn't support this yet.";
const OTHER_VERSION = 'e2e-other';
/** Server build times one day either side of the e2e web build (E2E_APP_BUILT_AT). */
const ONE_DAY_MS = 86_400_000;
const WEB_BUILT_MS = Date.parse(E2E_APP_BUILT_AT);
const OLDER_BUILT_AT = new Date(WEB_BUILT_MS - ONE_DAY_MS).toISOString();
const NEWER_BUILT_AT = new Date(WEB_BUILT_MS + ONE_DAY_MS).toISOString();
const STATUS_NOT_FOUND = 404;

/**
 * Serves the real GET /v1/me with its `server` build replaced, and opens the app.
 * @param page - the Playwright page.
 * @param builtAt - the server's build time; its version always differs from the web build's.
 */
async function openWithServerBuild(page: Page, builtAt: string): Promise<void> {
  await page.route('**/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    return route.fulfill({
      response,
      json: { ...body, server: { version: OTHER_VERSION, builtAt } },
    });
  });
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
}

const banner = (page: Page) => page.getByRole('status').filter({ hasText: BANNER_TEXT });

test('matching builds show no banner', async ({ page }) => {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-name')).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test('an older server shows the banner, How to update opens About, and Dismiss lasts the session', async ({
  page,
}) => {
  await openWithServerBuild(page, OLDER_BUILT_AT);
  await expect(banner(page)).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'Reload' })).toHaveCount(0);
  await banner(page).getByRole('button', { name: 'How to update' }).click();
  await expect(page).toHaveURL(/\/settings\/about/);
  await expect(
    page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('link', { name: 'About', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#about-update')).toBeVisible();
  await expect(page.locator('#about-update')).toContainText('docker compose up -d --build');
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('link', { name: '← Chat' })
    .click();
  await banner(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.chat-header-name')).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test('a newer server shows the banner with Reload', async ({ page }) => {
  await openWithServerBuild(page, NEWER_BUILT_AT);
  await expect(banner(page)).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'How to update' })).toHaveCount(0);
});

test('an older server answering a generic 404 reads as unsupported', async ({ page }) => {
  await page.route('**/v1/messages', (route) =>
    route.fulfill({
      status: STATUS_NOT_FOUND,
      json: { code: 'not_found', message: 'not found' },
    }),
  );
  await openWithServerBuild(page, OLDER_BUILT_AT);
  await expect(banner(page)).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill('Hello');
  await box.press('Enter');
  await expect(page.locator('.turn-error').getByRole('alert')).toContainText(UNSUPPORTED_TEXT);
});
