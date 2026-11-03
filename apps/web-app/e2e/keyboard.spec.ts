import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const MENU_TRIGGER = 'Account menu for e2e-user';
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** Extra Tab presses beyond the focusable count, proving the trap wraps. */
const TAB_OVERSHOOT = 3;

/** Focusable descendants that are rendered; hidden tab panels keep tabindex="0" but are not in the Tab order. */
function focusables(dialog: Locator): Locator {
  return dialog.locator(FOCUSABLE).filter({ visible: true });
}

function trigger(page: Page): Locator {
  return page.getByRole('button', { name: MENU_TRIGGER });
}

async function openMenuWithKeyboard(page: Page): Promise<void> {
  await trigger(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
}

async function openSettingsWithKeyboard(page: Page): Promise<Locator> {
  await openMenuWithKeyboard(page);
  await expect(page.getByRole('menuitem', { name: 'System' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Agents' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Skills' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Tools' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function focusIsInside(dialog: Locator): Promise<boolean> {
  return dialog.evaluate((node) => node.contains(document.activeElement));
}

async function tabAround(page: Page, dialog: Locator): Promise<void> {
  const count = await focusables(dialog).count();
  for (let press = 0; press < count + TAB_OVERSHOOT; press += 1) {
    await page.keyboard.press('Tab');
    expect(await focusIsInside(dialog)).toBe(true);
  }
}

async function expectArrowWrap(page: Page): Promise<void> {
  const system = page.getByRole('menuitem', { name: 'System' });
  const agents = page.getByRole('menuitem', { name: 'Agents' });
  const skills = page.getByRole('menuitem', { name: 'Skills' });
  const tools = page.getByRole('menuitem', { name: 'Tools' });
  const settings = page.getByRole('menuitem', { name: 'Settings' });
  const signOut = page.getByRole('menuitem', { name: 'Sign out' });
  await expect(system).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(agents).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(skills).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(tools).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(settings).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(signOut).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(system).toBeFocused();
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

test.describe('settings modal keyboard', () => {
  test('traps Tab and Shift+Tab, Escape restores focus', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const dialog = await openSettingsWithKeyboard(page);
    expect(await focusIsInside(dialog)).toBe(true);
    await tabAround(page, dialog);
    await focusables(dialog).first().focus();
    await page.keyboard.press('Shift+Tab');
    await expect(focusables(dialog).last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
    expect(errors).toEqual([]);
  });
});
