import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const TABLET_VIEWPORT = { width: 800, height: 844 };
const ICON_RAIL_WIDTH = 64;
const HALF = 2;

const rail = (page: Page) => page.getByRole('navigation', { name: 'Agents' });
const row = (page: Page) => rail(page).getByRole('button', { name: `@${AGENT_HANDLE}` });
const tooltip = (page: Page) => page.getByRole('tooltip');

test.use({ viewport: TABLET_VIEWPORT });

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('is a 64px rail with the labels hidden and no menu button', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const box = await rail(page).boundingBox();
  expect(box?.width).toBe(ICON_RAIL_WIDTH);
  const label = await row(page).locator('.rail-item-text').boundingBox();
  expect(label?.width).toBeLessThanOrEqual(1);
  await expect(row(page).locator('img.agent-avatar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open agent list' })).toHaveCount(0);
  await expect(page.locator('select')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('shows the handle in a tooltip on hover and keyboard focus', async ({ page }) => {
  await signIn(page);
  await expect(tooltip(page)).toHaveCount(0);
  await row(page).hover();
  await expect(tooltip(page)).toHaveText(`@${AGENT_HANDLE}`);
  await expect(tooltip(page)).toBeVisible();
  await page.mouse.move(TABLET_VIEWPORT.width / HALF, TABLET_VIEWPORT.height / HALF);
  await expect(tooltip(page)).toHaveCount(0);
  await row(page).focus();
  await expect(tooltip(page)).toHaveText(`@${AGENT_HANDLE}`);
  await page.keyboard.press('Escape');
  await expect(tooltip(page)).toHaveCount(0);
});

test('keeps the row name accessible and the account menu reachable', async ({ page }) => {
  await signIn(page);
  await expect(row(page)).toBeVisible();
  await page.getByRole('button', { name: 'Account menu for e2e-user' }).click();
  await expect(page.getByRole('menu')).toBeInViewport({ ratio: 1 });
});
