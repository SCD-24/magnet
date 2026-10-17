import { expect, test, type Page } from '@playwright/test';

const USERNAME = 'e2e-user';
const TAB_NAMES = ['Account', 'Appearance', 'About'];
/** Longer than the 2s row highlight so its removal can be observed. */
const HIGHLIGHT_GONE_MS = 5000;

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
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/settings#about-app');
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  await selectedTab(page, 'About');
  const row = page.locator('#about-app');
  await expect(row).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute('data-highlighted', '');
  await expect(row).not.toHaveAttribute('data-highlighted', { timeout: HIGHLIGHT_GONE_MS });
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
