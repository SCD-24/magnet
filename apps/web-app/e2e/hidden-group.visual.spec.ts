import { expect, test, type Page } from '@playwright/test';
import { expectScreen, isMobileProject, openApp, useFixedClock } from './support/visual';

const TABLET_VIEWPORT = { width: 800, height: 900 };

// The visual projects pin the time zone, locale and colour scheme; the clock is frozen here.
useFixedClock();

const rail = (page: Page) => page.getByRole('navigation', { name: 'Agents' });

async function hideAndExpand(page: Page): Promise<void> {
  await rail(page).getByRole('button', { name: '@second-bot' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
  await rail(page)
    .getByRole('button', { name: /^Hidden \(/ })
    .click();
  await expect(rail(page).getByRole('list', { name: 'Hidden agents' })).toBeVisible();
}

test.describe('expanded Hidden group snapshots', () => {
  test('hidden-group-desktop', async ({ page, request }, info) => {
    test.skip(isMobileProject(info.project.name), 'desktop only');
    await openApp(page, request, { agents: 'two' });
    await hideAndExpand(page);
    await expectScreen(page, 'hidden-group-desktop');
  });

  test('hidden-group-tablet', async ({ page, request }, info) => {
    test.skip(isMobileProject(info.project.name), 'tablet uses the desktop projects');
    await page.setViewportSize(TABLET_VIEWPORT);
    await openApp(page, request, { agents: 'two' });
    await hideAndExpand(page);
    await expectScreen(page, 'hidden-group-tablet');
  });

  test('hidden-group-mobile', async ({ page, request }, info) => {
    test.skip(!isMobileProject(info.project.name), 'mobile only');
    await openApp(page, request, { agents: 'two' });
    await page.getByRole('button', { name: 'Open agent list' }).click();
    await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
    await hideAndExpand(page);
    await expectScreen(page, 'hidden-group-mobile');
  });
});
