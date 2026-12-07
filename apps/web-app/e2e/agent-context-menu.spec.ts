import { expect, test, type Locator, type Page } from '@playwright/test';
import { signIn } from './support/a11y';
import { AGENT_HANDLE } from './support/visual';

// Touch long-press (the fourth way to open the menu) is covered by Jest only: it needs
// PointerEvent pointerType 'touch' and fake timers, which Playwright's desktop project lacks.

const ROW_NAME = `@${AGENT_HANDLE}`;
const PANEL_NAME = `${ROW_NAME} details`;
const OPEN_DETAILS = 'Open details';
const EDIT_PROFILE = 'Edit profile';
const RENAME = 'Rename…';
const MOVE = 'Move to section…';
const MARK_READ = 'Mark read';
const HIDE = 'Hide from sidebar';
const ARCHIVE = 'Archive agent';
const DELETE = 'Delete permanently…';
// Archive and Delete are off for the only (first) agent, so their rows also carry the reason.
const ITEMS = [OPEN_DETAILS, EDIT_PROFILE, RENAME, MOVE, MARK_READ, HIDE, ARCHIVE, DELETE].map(
  (name) => new RegExp(`^${name}`),
);
const ELSEWHERE = { x: 900, y: 500 };

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** The agent's row in the 'Agents' nav. */
function agentRow(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Agents' }).getByRole('button', { name: ROW_NAME });
}

/** Opens the menu with a right-click and waits for it. */
async function openByRightClick(page: Page): Promise<Locator> {
  await agentRow(page).click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

function openTests(): void {
  test('right-click shows eight menu items with the first focused', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const menu = await openByRightClick(page);
    await expect(menu.getByRole('menuitem')).toHaveText(ITEMS);
    await expect(menu.getByRole('menuitem', { name: OPEN_DETAILS })).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('Shift+F10 on the focused row opens the menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await agentRow(page).focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menu')).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function contextMenuKeyTests(): void {
  test('the ContextMenu key on the focused row opens the menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await agentRow(page).focus();
    await page.keyboard.press('ContextMenu');
    await expect(page.getByRole('menu')).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function navigationTests(): void {
  test('arrow keys, Home and End move focus and wrap', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const menu = await openByRightClick(page);
    const item = (name: string) => menu.getByRole('menuitem', { name });
    await page.keyboard.press('ArrowDown');
    await expect(item(EDIT_PROFILE)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(item(RENAME)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(item(MOVE)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(item(MARK_READ)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item(MOVE)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item(RENAME)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item(EDIT_PROFILE)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item(OPEN_DETAILS)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item(DELETE)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(item(OPEN_DETAILS)).toBeFocused();
    await page.keyboard.press('End');
    await expect(item(DELETE)).toBeFocused();
    expect(errors).toEqual([]);
  });
}

function actionTests(): void {
  test('Open details by click opens the agent panel and closes the menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const menu = await openByRightClick(page);
    await menu.getByRole('menuitem', { name: OPEN_DETAILS }).click();
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('Open details by Enter opens the agent panel and closes the menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openByRightClick(page);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function itemTests(): void {
  test('Mark read closes the menu and focuses the row', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const menu = await openByRightClick(page);
    await menu.getByRole('menuitem', { name: MARK_READ }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(agentRow(page)).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('Hide from sidebar is aria-disabled with a single agent', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const menu = await openByRightClick(page);
    await expect(menu.getByRole('menuitem', { name: HIDE })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(errors).toEqual([]);
  });
}

function dismissTests(): void {
  test('Escape closes the menu and focuses the row', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openByRightClick(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(agentRow(page)).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('clicking elsewhere closes the menu', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await openByRightClick(page);
    await page.mouse.click(ELSEWHERE.x, ELSEWHERE.y);
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test.describe('agent context menu (open)', openTests);
test.describe('agent context menu (ContextMenu key)', contextMenuKeyTests);
test.describe('agent context menu (items)', itemTests);
test.describe('agent context menu (keyboard navigation)', navigationTests);
test.describe('agent context menu (actions)', actionTests);
test.describe('agent context menu (dismiss)', dismissTests);
