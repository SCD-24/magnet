import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectNoSeriousViolations } from './support/a11y';
import { MOCK_URL } from './support/visual';
import { openSettings } from './support/webSearch';

const THEME_KEY = 'magnet.theme';
const APPEARANCE = '#appearance-theme';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const html = (page: Page): Locator => page.locator('html');

async function openAppearance(page: Page): Promise<Locator> {
  const settings = await openSettings(page);
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('link', { name: 'Appearance', exact: true })
    .click();
  await expect(page).toHaveURL(/\/settings\/appearance$/);
  const group = settings.getByRole('group', { name: 'Theme' });
  await expect(group).toBeVisible();
  return group;
}

async function choose(group: Locator, name: 'Light' | 'Dark' | 'Auto'): Promise<void> {
  await group.getByRole('radio', { name }).check();
  await expect(group.getByRole('radio', { name })).toBeChecked();
}

const background = (page: Page): Promise<string> =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test('choosing Dark sets data-theme on <html> and survives a reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const group = await openAppearance(page);
  await choose(group, 'Dark');
  await expect(html(page)).toHaveAttribute('data-theme', 'dark');
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), THEME_KEY))
    .toBe('dark');

  await page.reload();
  // The reload keeps the settings page open; the chat header is behind it.
  await expect(page).toHaveURL(/\/settings\/appearance$/);
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
  await expect(html(page)).toHaveAttribute('data-theme', 'dark');
});

test('choosing Light overrides an emulated dark OS', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const group = await openAppearance(page);
  await choose(group, 'Auto');
  const osDark = await background(page);
  await choose(group, 'Light');
  await expect(html(page)).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => background(page)).not.toBe(osDark);
});

test('Auto removes data-theme and follows the emulated scheme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const group = await openAppearance(page);
  await choose(group, 'Light');
  await expect(html(page)).toHaveAttribute('data-theme', 'light');
  const light = await background(page);

  await choose(group, 'Auto');
  await expect(html(page)).not.toHaveAttribute('data-theme');
  await expect.poll(() => background(page)).not.toBe(light);
  const dark = await background(page);

  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => background(page)).not.toBe(dark);
  await expect(html(page)).not.toHaveAttribute('data-theme');
});

for (const scheme of ['light', 'dark'] as const) {
  test(`the Appearance panel has no serious axe violations in ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const group = await openAppearance(page);
    await choose(group, scheme === 'light' ? 'Light' : 'Dark');
    await expect(html(page)).toHaveAttribute('data-theme', scheme);
    await expectNoSeriousViolations(page, APPEARANCE);
  });
}
