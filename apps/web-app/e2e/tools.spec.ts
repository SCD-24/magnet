import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

const MENU_TRIGGER = 'Account menu for e2e-user';
const TOOL = 'Files';
const SWITCH_NAME = `Include in new agents: ${TOOL}`;

const card = (page: Page) => page.getByRole('region', { name: TOOL, exact: true });

test('turns a tool off and resets it to its default', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  await page.getByRole('button', { name: MENU_TRIGGER }).click();
  await page.getByRole('menuitem', { name: 'Tools' }).click();
  await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeVisible();
  await expect(page.getByText(/Choose which ones new agents get\./)).toBeVisible();
  const request = page.getByRole('link', { name: 'Request a tool (opens in a new tab)' });
  await expect(request).toHaveAttribute('target', '_blank');
  await expect(request).toHaveAttribute('href', /^https?:\/\//);

  await expect(page.getByRole('heading', { name: 'Web fetch', level: 2 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Web search', level: 2 })).toBeVisible();

  const toggle = card(page).getByRole('switch', { name: SWITCH_NAME });
  const reset = card(page).getByRole('button', { name: 'Reset to default' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(reset).toHaveCount(0);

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
