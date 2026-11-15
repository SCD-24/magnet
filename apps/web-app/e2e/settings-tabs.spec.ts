import { expect, test, type Page } from '@playwright/test';
import { openSettings } from './support/webSearch';

const USERNAME = 'e2e-user';
const PAGE_NAMES = ['Account', 'Appearance', 'About'];
/** The row highlight lasts 2s (HIGHLIGHT_MS in src/settings/useRowHighlight.ts). */
const HIGHLIGHT_MS = 2000;
const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
};

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Settings' });
const link = (page: Page, name: string) => nav(page).getByRole('link', { name, exact: true });

async function currentPage(page: Page, name: string): Promise<void> {
  await expect(link(page, name)).toHaveAttribute('aria-current', 'page');
}

async function openSettingsFromMenu(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
}

test('the sidebar lists the personal pages and marks the open one', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openSettingsFromMenu(page);
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(nav(page).getByRole('link').first()).toHaveText('← Chat');
  for (const name of PAGE_NAMES) await expect(link(page, name)).toBeVisible();
  await currentPage(page, 'Account');
  await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1);
  for (const name of PAGE_NAMES) {
    await link(page, name).click();
    await currentPage(page, name);
    await expect(page).toHaveURL(new RegExp(`/settings/${name.toLowerCase()}$`));
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
    await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1);
  }
  expect(errors).toEqual([]);
});

test('sidebar items are links that can be reached with Tab and Enter', async ({ page }) => {
  await openSettingsFromMenu(page);
  await expect(link(page, 'Appearance')).toHaveAttribute('href', '/settings/appearance');
  await link(page, 'Account').focus();
  await page.keyboard.press('Tab');
  await expect(link(page, 'Appearance')).toBeFocused();
  await page.keyboard.press('Enter');
  await currentPage(page, 'Appearance');
  await expect(page).toHaveURL(/\/settings\/appearance$/);
});

test('Back returns to the previous settings page', async ({ page }) => {
  await openSettingsFromMenu(page);
  await link(page, 'About').click();
  await currentPage(page, 'About');
  await page.goBack();
  await currentPage(page, 'Account');
  await expect(page).toHaveURL(/\/settings\/account$/);
});

test('deep link opens the row on its page', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.clock.install();
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings/about#about-app');
  await currentPage(page, 'About');
  const row = page.locator('#about-app');
  await expect(row).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute('data-highlighted', '');
  await page.clock.runFor(HIGHLIGHT_MS);
  await expect(row).not.toHaveAttribute('data-highlighted');
  expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe('/settings/about#about-app');
  await link(page, '← Chat').click();
  await expect(nav(page)).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe('/');
  expect(errors).toEqual([]);
});

test('an unknown row on the Account page opens the page without a highlight', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings/account#notifications');
  await currentPage(page, 'Account');
  await expect(nav(page).getByRole('link', { name: 'Notifications' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('deep link to the theme row opens Appearance', async ({ page }) => {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings/appearance#appearance-theme');
  await currentPage(page, 'Appearance');
  await expect(page.locator('#appearance-theme')).toBeVisible();
});

/** One provider row as GET /v1/model-providers lists it. */
interface ProviderRow {
  provider: string;
  connected: boolean;
  authKind: string;
  keyHint: string | null;
  status: string;
  connectedAt: string;
  subscriptionAvailable: boolean;
  hasApiKey: boolean;
  hasSubscription: boolean;
  authMode: 'api_key' | 'subscription' | null;
}

/** Anthropic connected with a key and no subscription. */
const ANTHROPIC_KEY_ROW: ProviderRow = {
  provider: 'anthropic',
  connected: true,
  authKind: 'api_key',
  keyHint: 'k9x2',
  status: 'active',
  connectedAt: new Date(0).toISOString(),
  subscriptionAvailable: false,
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key',
};

/**
 * Serves the real listing with Anthropic connected, so its Disconnect button shows. The Anthropic
 * row is kept here: GET lists it, and PUT /v1/model-providers/anthropic/auth-mode updates it.
 * @param page - the Playwright page.
 * @param overrides - fields of the Anthropic row to change from a key-connected row.
 * @returns the parsed auth-mode PUT bodies received, in order.
 */
async function connectAnthropic(
  page: Page,
  overrides: Partial<ProviderRow> = {},
): Promise<unknown[]> {
  let anthropic: ProviderRow = { ...ANTHROPIC_KEY_ROW, ...overrides };
  const authModeBodies: unknown[] = [];
  await page.route('**/v1/model-providers', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { providers: unknown[] };
    return route.fulfill({ response, json: { ...body, providers: [anthropic] } });
  });
  await page.route('**/v1/model-providers/anthropic/auth-mode', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const sent = route.request().postDataJSON() as { authMode: ProviderRow['authMode'] };
    authModeBodies.push(sent);
    anthropic = { ...anthropic, authMode: sent.authMode };
    return route.fulfill({ status: 200, json: anthropic });
  });
  return authModeBodies;
}

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test(`Escape in the Disconnect question cancels it first, then leaves Settings open (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await connectAnthropic(page);
    const settings = await openSettings(page);
    const trigger = settings.getByRole('button', { name: /Disconnect Anthropic/ });
    await trigger.click();
    const confirm = settings.getByRole('group', { name: 'Confirm disconnecting Anthropic' });
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(nav(page)).toBeVisible();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(/\/settings\/account$/);
  });
}

test('no subscription UI for Anthropic when the subscription flag is off', async ({ page }) => {
  await connectAnthropic(page);
  const settings = await openSettings(page);
  await expect(
    settings.locator('.provider-anthropic').getByText('Connected', { exact: true }),
  ).toBeVisible();
  await expect(settings.getByRole('switch', { name: 'Use my Claude subscription' })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: 'Use my Claude subscription' })).toHaveCount(0);
  await expect(page.locator('#anthropic-auth-mode')).toHaveCount(0);
});

test('the subscription switch sends the auth mode when toggled from the keyboard', async ({
  page,
}) => {
  const authModeBodies = await connectAnthropic(page, {
    subscriptionAvailable: true,
    hasSubscription: true,
  });
  const settings = await openSettings(page);
  const toggle = settings.getByRole('switch', { name: 'Use my Claude subscription' });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  expect(authModeBodies).toEqual([{ authMode: 'subscription' }]);
});
