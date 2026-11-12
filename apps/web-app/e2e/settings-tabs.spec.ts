import { expect, test, type Page } from '@playwright/test';
import { openSettings } from './support/webSearch';

const USERNAME = 'e2e-user';
const TAB_NAMES = ['Account', 'Appearance', 'About'];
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

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });

async function selectedTab(page: Page, name: string): Promise<void> {
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
}

async function openSettingsFromMenu(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
}

test('switches tabs with the keyboard', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openSettingsFromMenu(page);
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const list = dialog.getByRole('tablist', { name: 'Settings sections' });
  await expect(list.getByRole('tab')).toHaveText(TAB_NAMES);
  await selectedTab(page, 'Account');
  await tab(page, 'Account').focus();
  await page.keyboard.press('ArrowDown');
  await selectedTab(page, 'Appearance');
  await expect(dialog.getByRole('tabpanel', { name: 'Appearance' })).toBeVisible();
  await expect(page.locator('#settings-panel-account')).toBeHidden();
  await page.keyboard.press('ArrowDown');
  await selectedTab(page, 'About');
  await page.keyboard.press('ArrowDown');
  await selectedTab(page, 'Account');
  await page.keyboard.press('End');
  await selectedTab(page, 'About');
  await page.keyboard.press('Home');
  await selectedTab(page, 'Account');
  await page.keyboard.press('ArrowUp');
  await selectedTab(page, 'About');
  expect(errors).toEqual([]);
});

test('the tab list is vertical, so Left and Right do nothing', async ({ page }) => {
  await openSettingsFromMenu(page);
  const list = page.getByRole('tablist', { name: 'Settings sections' });
  await expect(list).toHaveAttribute('aria-orientation', 'vertical');
  await tab(page, 'Account').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await selectedTab(page, 'Account');
});

test('deep link opens the row on the right tab', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.clock.install();
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings#about-app');
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  await selectedTab(page, 'About');
  const row = page.locator('#about-app');
  await expect(row).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute('data-highlighted', '');
  await page.clock.runFor(HIGHLIGHT_MS);
  await expect(row).not.toHaveAttribute('data-highlighted');
  expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe('/settings#about-app');
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe('/');
  expect(errors).toEqual([]);
});

for (const hash of ['notifications', 'notifications-per-agent']) {
  test(`removed #${hash} deep link falls back to Account`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.routeWebSocket(/\/v1\/stream/, () => undefined);
    await page.goto(`/settings#${hash}`);
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await selectedTab(page, 'Account');
    await expect(tab(page, 'Notifications')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('deep link to the theme row selects Appearance', async ({ page }) => {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings#appearance-theme');
  await selectedTab(page, 'Appearance');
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
  test(`Escape in the Disconnect question cancels it first, then closes Settings (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await connectAnthropic(page);
    const dialog = await openSettings(page);
    const trigger = dialog.getByRole('button', { name: /Disconnect Anthropic/ });
    await trigger.click();
    const confirm = dialog.getByRole('group', { name: 'Confirm disconnecting Anthropic' });
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });
}

test('no subscription UI for Anthropic when the subscription flag is off', async ({ page }) => {
  await connectAnthropic(page);
  const dialog = await openSettings(page);
  await expect(
    dialog.locator('.provider-anthropic').getByText('Connected', { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByRole('switch', { name: 'Use my Claude subscription' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Use my Claude subscription' })).toHaveCount(0);
  await expect(page.locator('#anthropic-auth-mode')).toHaveCount(0);
});

test('the subscription switch sends the auth mode when toggled from the keyboard', async ({
  page,
}) => {
  const authModeBodies = await connectAnthropic(page, {
    subscriptionAvailable: true,
    hasSubscription: true,
  });
  const dialog = await openSettings(page);
  const toggle = dialog.getByRole('switch', { name: 'Use my Claude subscription' });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  expect(authModeBodies).toEqual([{ authMode: 'subscription' }]);
});
