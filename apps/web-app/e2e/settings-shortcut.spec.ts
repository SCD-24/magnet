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

function openTests(): void {
  test('opens Settings and returns focus to the account trigger on close', async ({ page }) => {
    const errors = collectPageErrors(page);
    const trigger = await signInAndFocusTrigger(page);
    await page.keyboard.press(SHORTCUT);
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
}

function guardTests(): void {
  test('does not open a second dialog while Settings is open', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signInAndFocusTrigger(page);
    await page.keyboard.press(SHORTCUT);
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press(SHORTCUT);
    await expect(dialog).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test('is ignored while typing in the composer', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.locator('.chat-header-model'));
    await page.getByRole('textbox').first().focus();
    await page.keyboard.press(SHORTCUT);
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);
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
