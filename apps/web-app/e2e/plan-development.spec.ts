import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

const PANEL_NAME = '@triage-bot details';
const FILE_SHA = 'e'.repeat(64);
const DECIDE_URL = /\/v1\/plans\/[^/]+\/standards\/decide$/;
const APPLIED_TEXT = 'The standards the agent read from the repository file are in use.';

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  const seed = await request.post(`${MOCK_URL}/__mock/plans`, {
    data: { plans: 'seeded', standards: 'pending', health: 'listed' },
  });
  expect(seed.ok()).toBe(true);
  const on = await request.post(`${MOCK_URL}/__mock/development`, { data: { on: true } });
  expect(on.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** Opens the agent panel's Plans tab and returns the open plan's card. */
async function openPlan(page: Page): Promise<Locator> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  await panel
    .getByRole('tablist', { name: 'Agent sections' })
    .getByRole('tab', { name: 'Plans needs you' })
    .click();
  const plan = panel.getByRole('article', { name: 'Plan' });
  await expect(plan.getByRole('heading', { name: 'team/web' })).toBeVisible();
  return plan;
}

test('the standards card shows the pending repository file and approving applies it', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const plan = await openPlan(page);
  const card = plan.getByRole('region', { name: 'Repository standards' });
  await expect(card.getByText('1 value that waits for you', { exact: false })).toBeVisible();
  const waiting = card.getByRole('list', { name: 'Values that wait' });
  await expect(waiting.getByText('Coding: Longest file')).toBeVisible();
  await expect(waiting.getByText('yours: 400')).toBeVisible();
  await expect(waiting.getByText('the file: 800')).toBeVisible();
  const decided = page.waitForRequest(
    (req) => req.method() === 'POST' && DECIDE_URL.test(req.url()),
  );
  await card.getByRole('button', { name: "Use the file's values" }).click();
  expect((await decided).postDataJSON()).toEqual({ sha256: FILE_SHA, approve: true });
  await expect(card).toHaveCount(0);
  await expect(plan.getByText(APPLIED_TEXT)).toBeVisible();
  expect(errors).toEqual([]);
});

test('the checks card lists the slowest test, the flaky test and check, and the check over budget', async ({
  page,
}) => {
  const errors = collectPageErrors(page);
  await signIn(page);
  const plan = await openPlan(page);
  await plan.getByText('Test health', { exact: true }).click();
  const slowest = plan.getByRole('region', { name: 'Slowest tests' });
  await expect(
    slowest.getByRole('row', { name: /reports exports the shown rows as CSV/ }),
  ).toContainText('8.2 s');
  const flakyTests = plan.getByRole('region', { name: 'Flaky tests' });
  await expect(flakyTests.getByRole('row', { name: /reports keeps the sort order/ })).toContainText(
    'flaky in 3 of 14 runs',
  );
  const flakyChecks = plan.getByRole('region', { name: 'Flaky checks' });
  await expect(flakyChecks.getByRole('row', { name: /unit/ })).toContainText('2 of 9 times');
  const budget = plan.getByRole('region', { name: 'Over their time budget' });
  await expect(budget.getByRole('row', { name: /types/ })).toContainText('4 min 30 s');
  await expect(budget.getByRole('row', { name: /types/ })).toContainText('3 min 45 s');
  expect(errors).toEqual([]);
});
