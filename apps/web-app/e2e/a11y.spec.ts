import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';

const PANEL_NAME = '@triage-bot details';
const MENU_TRIGGER = 'Account menu for e2e-user';
const ACCOUNT_ROOT = '.account';
const PANEL_ROOT = 'aside.agent-panel';
const DIALOG_ROOT = '[role="dialog"]';

async function openMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

async function openPicker(page: Page): Promise<void> {
  await page.locator('.chat-header-model').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Model' })).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  await openMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

test.describe('axe: serious and critical violations', () => {
  test('model picker in the agent panel', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openPicker(page);
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  });

  test('avatar menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openMenu(page);
    await expectNoSeriousViolations(page, ACCOUNT_ROOT);
    expect(errors).toEqual([]);
  });

  test('account settings modal', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openSettings(page);
    await expectNoSeriousViolations(page, DIALOG_ROOT);
    expect(errors).toEqual([]);
  });
});
