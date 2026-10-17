import { expect, test, type Locator, type Page } from '@playwright/test';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
/** Chromium reports the host OS: Cmd on macOS, Ctrl elsewhere (Linux CI). */
const SHORTCUT = process.platform === 'darwin' ? 'Meta+,' : 'Control+,';
const ACCOUNT_TRIGGER = /Account menu for/;

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Waits for the app's automatic redirect through the stubbed OIDC provider to reach the chat header. */
async function signIn(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.locator('.chat-header-model')).toBeVisible();
}

/** Signs in, focuses the account trigger and returns it. */
async function signInAndFocusTrigger(page: Page): Promise<Locator> {
  await signIn(page);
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
    await signIn(page);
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
