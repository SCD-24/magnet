import { expect, type Page } from '@playwright/test';
import { AGENT_HANDLE, USERNAME } from './visual';

const PANEL_NAME = `@${AGENT_HANDLE} details`;
const DRAWER_MAX_WIDTH = 639;

function isDrawerLayout(page: Page): boolean {
  return (page.viewportSize()?.width ?? Infinity) <= DRAWER_MAX_WIDTH;
}

export async function openDrawer(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open agent list' }).click();
  await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
}

export async function openAccountMenu(page: Page): Promise<void> {
  if (isDrawerLayout(page)) await openDrawer(page);
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

export async function openSettings(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeVisible();
}

export async function openPanel(page: Page): Promise<void> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel.or(page.getByRole('dialog', { name: PANEL_NAME }))).toBeVisible();
}
