import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { openSettingsPage } from './support/settings';

const TOOL = 'Files';
const SWITCH_NAME = 'New agents get this';

const card = (page: Page) => page.getByRole('region', { name: TOOL, exact: true });

test('turns a tool off and resets it to its default', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await openSettingsPage(page, 'Tools', 'tools');
  await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeVisible();
  await page.getByText('Learn more', { exact: true }).click();
  await expect(page.getByText(/Choose which ones new agents get\./)).toBeVisible();
  const request = page.getByRole('link', { name: 'Request a tool (opens in a new tab)' });
  await expect(page.locator('footer').getByRole('link', { name: /Request a tool/ })).toBeVisible();
  await expect(request).toHaveAttribute('target', '_blank');
  await expect(request).toHaveAttribute('href', /^https?:\/\//);

  await expect(page.getByRole('heading', { name: 'Web fetch', level: 3 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Web search', level: 3 })).toBeVisible();

  const toggle = card(page).getByRole('switch', { name: SWITCH_NAME });
  const reset = card(page).getByRole('button', { name: 'Reset to default' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(reset).toHaveCount(0);

  await card(page).getByText('More', { exact: true }).click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(card(page).getByRole('status')).toHaveText(
    `${TOOL} will not be included in new agents.`,
  );
  await expect(reset).toBeVisible();

  await reset.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(card(page).getByRole('status')).toHaveText(`${TOOL} reset to default.`);
  await expect(reset).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('lists Ask the user off by default, as an opt-in tool', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await openSettingsPage(page, 'Tools', 'tools');
  const ask = page.getByRole('region', { name: 'Ask the user', exact: true });
  await expect(ask).toBeVisible();
  await expect(ask.getByRole('switch', { name: SWITCH_NAME })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await expect(ask.getByRole('button', { name: 'Reset to default' })).toHaveCount(0);
  expect(errors).toEqual([]);
});
