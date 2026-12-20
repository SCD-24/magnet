import { expect, type Locator, type Page } from '@playwright/test';
import { SETTINGS_PAGES } from '../../src/settings/settingsRoutes';
import { MENU_TRIGGER } from './visual';

export const MOCK_SETTINGS_PAGES = SETTINGS_PAGES.filter((page) => page.id !== 'development');

export const settingsNav = (page: Page): Locator =>
  page.getByRole('navigation', { name: 'Settings' });

export const settingsLink = (page: Page, name: string): Locator =>
  settingsNav(page).getByRole('link', { name, exact: true });

export async function openSettingsPage(page: Page, label: string, slug: string): Promise<void> {
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(settingsNav(page)).toBeVisible();
  await settingsLink(page, label).click();
  await expect(page).toHaveURL(new RegExp(`/settings/${slug}$`));
  await expect(settingsLink(page, label)).toHaveAttribute('aria-current', 'page');
}

export async function backToChat(page: Page): Promise<void> {
  await settingsNav(page).getByRole('link', { name: '← Chat' }).click();
  await expect(page).toHaveURL(/\/$/);
}
