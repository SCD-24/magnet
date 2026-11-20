import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

const HANDLE = 'triage-bot';
const PANEL_NAME = `@${HANDLE} details`;

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/plans`, { data: { plans: 'seeded' } });
  expect(seed.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** Opens the desktop side panel from the header toggle. */
async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  return panel;
}

function tabs(panel: Locator): Locator {
  return panel.getByRole('tablist', { name: 'Agent sections' });
}

test('approving the plan and acknowledging the finding clears what it needs', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  let panel = await openPanel(page);
  await tabs(panel).getByRole('tab', { name: 'Plans needs you' }).click();
  const plan = panel.getByRole('article', { name: 'Plan' });
  await expect(plan.getByRole('heading', { name: 'team/web' })).toBeVisible();
  await plan.getByRole('button', { name: 'Approve plan' }).click();
  await expect(plan.getByRole('region', { name: 'Your approval' })).toHaveCount(0);
  await plan.getByRole('button', { name: 'Acknowledge finding 1' }).click();
  await expect(plan.getByRole('button', { name: /^Acknowledge/ })).toHaveCount(0);
  await expect(plan.getByText('Acknowledged')).toBeVisible();
  await plan.getByRole('button', { name: 'Approve selected' }).click();
  await expect(plan.getByRole('region', { name: 'Checks to approve' })).toHaveCount(0);
  await plan.getByRole('button', { name: 'I have looked at these changes' }).click();
  await expect(plan.getByText('Gate: passed')).toBeVisible();
  await page.getByRole('button', { name: 'Close agent panel' }).click();
  panel = await openPanel(page);
  await expect(tabs(panel).getByRole('tab', { name: 'Plans', exact: true })).toBeVisible();
  await expect(tabs(panel).getByRole('tab', { name: 'Plans needs you' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('approving the proposed checks removes the card and lists the checks', async ({ page }) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const panel = await openPanel(page);
  await tabs(panel).getByRole('tab', { name: 'Plans needs you' }).click();
  const plan = panel.getByRole('article', { name: 'Plan' });
  const card = plan.getByRole('region', { name: 'Checks to approve' });
  await expect(card.getByRole('group', { name: 'Approved now: unit' })).toBeVisible();
  await expect(card.getByRole('group', { name: 'Proposed: unit' })).toBeVisible();
  await card.getByRole('button', { name: 'Approve selected' }).click();
  await expect(card).toHaveCount(0);
  const table = plan.getByRole('table', { name: 'Approved checks' });
  await expect(table.getByRole('row', { name: /unit/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /types/ })).toBeVisible();
  expect(errors).toEqual([]);
});
