import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectScreen, openApp, useFixedClock } from './support/visual';

useFixedClock();

async function openRoutines(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  // On a phone the details panel is a sheet, not a complementary landmark.
  await page.getByRole('tab', { name: 'Routines' }).click();
  const section = page.getByRole('region', { name: 'Routines', exact: true });
  await expect(section.getByRole('listitem').first()).toBeVisible();
  return section;
}

test.describe('routine dialog snapshots', () => {
  test.beforeEach(async ({ page, request }) => {
    await openApp(page, request);
  });

  test('routine-dialog-create', async ({ page }) => {
    const section = await openRoutines(page);
    await section.getByRole('button', { name: 'New routine' }).click();
    await expect(page.getByRole('dialog', { name: 'New routine' })).toBeVisible();
    await expectScreen(page, 'routine-dialog-create');
  });

  test('routine-dialog-errors', async ({ page }) => {
    const section = await openRoutines(page);
    await section.getByRole('button', { name: 'New routine' }).click();
    const dialog = page.getByRole('dialog', { name: 'New routine' });
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog.getByText('Give the routine a name.')).toBeVisible();
    await expectScreen(page, 'routine-dialog-errors');
  });

  test('routine-dialog-edit', async ({ page }) => {
    const section = await openRoutines(page);
    await section
      .getByRole('listitem')
      .filter({ hasText: 'Morning digest' })
      .first()
      .getByRole('button', { name: 'Edit', exact: true })
      .click();
    await expect(page.getByRole('dialog', { name: 'Edit routine' })).toBeVisible();
    await expectScreen(page, 'routine-dialog-edit');
  });
});
