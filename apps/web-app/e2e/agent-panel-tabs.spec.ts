import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const HANDLE = 'triage-bot';
const PANEL_NAME = `@${HANDLE} details`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const TAB_PRESSES = 12;

/** Opens the desktop side panel from the header toggle. */
async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  return panel;
}

function tab(panel: Locator, name: string): Locator {
  return panel.getByRole('tablist', { name: 'Agent sections' }).getByRole('tab', { name });
}

function desktopTests(): void {
  test('opens on Overview with Model and Notifications', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const panel = await openPanel(page);
    await expect(tab(panel, 'Overview')).toHaveAttribute('aria-selected', 'true');
    await expect(panel.getByRole('region', { name: `Model for @${HANDLE}` })).toBeVisible();
    await expect(panel.getByRole('region', { name: `Notifications for @${HANDLE}` })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

function keyboardTests(): void {
  test('arrow keys, Home and End move between tabs with wrap-around and activate them', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const panel = await openPanel(page);
    await tab(panel, 'Overview').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab(panel, 'Routines')).toBeFocused();
    await expect(panel.getByRole('tabpanel', { name: 'Routines' })).toBeVisible();
    await page.keyboard.press('End');
    await expect(tab(panel, 'Computer')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(tab(panel, 'Overview')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tab(panel, 'Computer')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tab(panel, 'Overview')).toHaveAttribute('aria-selected', 'true');
    expect(errors).toEqual([]);
  });
}

function memoryTests(): void {
  test('remembers the last tab when the panel is closed and reopened', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const panel = await openPanel(page);
    await tab(panel, 'Computer').click();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await openPanel(page);
    await expect(tab(panel, 'Computer')).toHaveAttribute('aria-selected', 'true');
    expect(errors).toEqual([]);
  });
}

function mobileTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('the tab row scrolls horizontally inside the sheet and Tab stays trapped', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    const row = dialog.getByRole('tablist', { name: 'Agent sections' });
    await expect(row).toHaveCSS('overflow-x', 'auto');
    expect((await row.boundingBox())?.width).toBe(MOBILE_VIEWPORT.width);
    for (let i = 0; i < TAB_PRESSES; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await dialog.evaluate((node) => node.contains(document.activeElement));
      expect(inside).toBe(true);
    }
    expect(errors).toEqual([]);
  });
}

test.describe('agent panel tabs (desktop)', desktopTests);
test.describe('agent panel tabs (keyboard)', keyboardTests);
test.describe('agent panel tabs (memory)', memoryTests);
test.describe('agent panel tabs (mobile)', mobileTests);
