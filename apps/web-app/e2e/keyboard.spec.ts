import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { MENU_TRIGGER } from './support/visual';
function trigger(page: Page): Locator {
  return page.getByRole('button', { name: MENU_TRIGGER });
}

async function openMenuWithKeyboard(page: Page): Promise<void> {
  await trigger(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
}

async function expectArrowWrap(page: Page): Promise<void> {
  const settings = page.getByRole('menuitem', { name: 'Settings' });
  const signOut = page.getByRole('menuitem', { name: 'Sign out' });
  const review = page.getByRole('menuitem', { name: /^Review/ });
  await expect(page.getByRole('menuitem')).toHaveText(['Settings', /^Review/, 'Sign out']);
  await expect(settings).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(review).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(signOut).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(settings).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(signOut).toBeFocused();
}

test.describe('avatar menu keyboard', () => {
  test('arrow keys move and wrap between items', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openMenuWithKeyboard(page);
    await expectArrowWrap(page);
    expect(errors).toEqual([]);
  });

  test('Escape closes the menu and refocuses the trigger', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openMenuWithKeyboard(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
    expect(errors).toEqual([]);
  });
});

test.describe('settings page keyboard', () => {
  test('Enter on Settings opens the page, Tab reaches the sidebar, Chat restores focus', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openMenuWithKeyboard(page);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/settings\/account$/);
    const nav = page.getByRole('navigation', { name: 'Settings' });
    await expect(nav).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const chat = nav.getByRole('link', { name: '← Chat' });
    await chat.focus();
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('link', { name: 'Account', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('link', { name: 'Appearance', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/settings\/appearance$/);
    await expect(nav.getByRole('link', { name: 'Appearance', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await chat.focus();
    await page.keyboard.press('Enter');
    await expect(nav).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
    expect(errors).toEqual([]);
  });
});
