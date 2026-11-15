import { expect, test, type Locator, type Page } from '@playwright/test';
import { signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

/** Chromium reports the host OS: Cmd on macOS, Ctrl elsewhere (Linux CI). */
const SHORTCUT = process.platform === 'darwin' ? 'Meta+,' : 'Control+,';
const ACCOUNT_TRIGGER = /Account menu for/;

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Signs in, focuses the account trigger and returns it. */
async function signInAndFocusTrigger(page: Page): Promise<Locator> {
  await signIn(page, (p) => p.locator('.chat-header-model'));
  const trigger = page.getByRole('button', { name: ACCOUNT_TRIGGER });
  await trigger.focus();
  await expect(trigger).toBeFocused();
  return trigger;
}

const settingsNav = (page: Page): Locator => page.getByRole('navigation', { name: 'Settings' });

function openTests(): void {
  test('opens Settings at /settings/account and Chat returns focus to the account trigger', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    const trigger = await signInAndFocusTrigger(page);
    await page.keyboard.press(SHORTCUT);
    await expect(page).toHaveURL(/\/settings\/account$/);
    await expect(settingsNav(page)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await settingsNav(page).getByRole('link', { name: '← Chat' }).click();
    await expect(settingsNav(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
}

function guardTests(): void {
  test('does not add a history entry while the Account page is open', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signInAndFocusTrigger(page);
    await page.keyboard.press(SHORTCUT);
    await expect(settingsNav(page)).toBeVisible();
    const length = await page.evaluate(() => window.history.length);
    await page.keyboard.press(SHORTCUT);
    await expect(settingsNav(page)).toHaveCount(1);
    await expect(page).toHaveURL(/\/settings\/account$/);
    expect(await page.evaluate(() => window.history.length)).toBe(length);
    expect(errors).toEqual([]);
  });

  test('is ignored while typing in the composer', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.locator('.chat-header-model'));
    await page.getByRole('textbox').first().focus();
    await page.keyboard.press(SHORTCUT);
    await expect(settingsNav(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/\/settings/);
    expect(errors).toEqual([]);
  });
}

test.describe('settings keyboard shortcut', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  openTests();
  guardTests();
});
