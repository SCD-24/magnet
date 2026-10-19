import { expect, test, type Page } from '@playwright/test';
import { expectScreen, isMobileProject, openApp, useFixedClock } from './support/visual';

useFixedClock();

async function openLaunchMembers(page: Page, mobile: boolean): Promise<void> {
  if (mobile) await page.getByRole('button', { name: 'Open agent list' }).click();
  await page
    .getByRole('list', { name: 'Rooms' })
    .getByRole('button', { name: /Launch plan/ })
    .click();
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  await page.getByRole('button', { name: /^Members, \d/ }).click();
  await expect(page.getByRole('dialog', { name: 'Room members' })).toBeVisible();
}

test.describe('room members snapshots', () => {
  test.beforeEach(async ({ page, request }) => {
    await openApp(page, request, { agents: 'two' });
  });

  test('room-members-list', async ({ page }, info) => {
    await openLaunchMembers(page, isMobileProject(info.project.name));
    await expectScreen(page, 'room-members-list');
  });

  test('room-members-menu', async ({ page }, info) => {
    await openLaunchMembers(page, isMobileProject(info.project.name));
    await page.getByRole('button', { name: 'More for @second-bot' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expectScreen(page, 'room-members-menu');
  });
});
