import { expect, type Locator, type Page } from '@playwright/test';
import { SETTINGS_PAGES } from '../../src/settings/settingsRoutes';
import { MENU_TRIGGER } from './visual';

/**
 * The settings pages the mock deployment offers. The mock is a flag-off deployment: its probe says
 * the development feature is off, so the Development page is not in the sidebar.
 */
export const MOCK_SETTINGS_PAGES = SETTINGS_PAGES.filter((page) => page.id !== 'development');

/** The settings sidebar. */
export const settingsNav = (page: Page): Locator =>
  page.getByRole('navigation', { name: 'Settings' });

/** One sidebar item. */
export const settingsLink = (page: Page, name: string): Locator =>
  settingsNav(page).getByRole('link', { name, exact: true });

/**
 * From the chat, opens Settings through the account menu, then a page through the sidebar.
 * @param page - the signed-in Playwright page.
 * @param label - the sidebar label of the page, such as "Skills" or "Agent guidance".
 * @param slug - the page's path segment under /settings.
 */
export async function openSettingsPage(page: Page, label: string, slug: string): Promise<void> {
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(settingsNav(page)).toBeVisible();
  await settingsLink(page, label).click();
  await expect(page).toHaveURL(new RegExp(`/settings/${slug}$`));
  await expect(settingsLink(page, label)).toHaveAttribute('aria-current', 'page');
}

/**
 * Leaves the settings area with the sidebar's Chat link.
 * @param page - the Playwright page on a settings page.
 */
export async function backToChat(page: Page): Promise<void> {
  await settingsNav(page).getByRole('link', { name: '← Chat' }).click();
  await expect(page).toHaveURL(/\/$/);
}
