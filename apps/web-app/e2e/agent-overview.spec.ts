import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';
import { AGENT_A_ID } from './mock/ids';
import { ACCESS_TOKEN } from './mock/oidc';
import { MOCK_URL } from './support/visual';

const PANEL_NAME = '@triage-bot details';
const PANEL_ROOT = 'aside.agent-panel';
const NARROW = { width: 700, height: 800 };
const PROVIDERS_HREF = '/settings/account#model-providers';

async function setStatus(request: APIRequestContext, status: string): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/overview`, { data: { status } });
  expect(response.ok()).toBe(true);
}

async function openOverview(page: Page): Promise<Locator> {
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel).toBeVisible();
  return panel;
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('status ok shows what the agent is running on', async ({ page }) => {
  const errors = collectPageErrors(page);
  const panel = await openOverview(page);
  const model = panel.getByRole('region', { name: 'Current model' });
  await expect(model).toContainText('Running on Claude Sonnet 4');
  await expect(model).toContainText('default');
  await expect(model.getByRole('link')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('usage shows totals and per-model rows, most expensive first', async ({ page }) => {
  const errors = collectPageErrors(page);
  const panel = await openOverview(page);
  const usage = panel.getByRole('region', { name: 'Usage, last 30 days' });
  for (const label of [
    'Calls',
    'Input tokens (total)',
    'Cache read tokens',
    'Cache write tokens',
    'Uncached input tokens',
    'Output tokens',
    'Cost',
  ]) {
    await expect(usage.locator('.usage-totals dt').getByText(label, { exact: true })).toBeVisible();
  }
  await expect(usage.locator('.usage-totals')).toContainText('1,200');
  await expect(usage.locator('.usage-totals')).toContainText('$0.15');
  const table = usage.getByRole('region', { name: 'Usage by model' }).getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText([
    'Model',
    'Calls',
    'Input',
    'Cache read',
    'Cache write',
    'Output',
    'Cost',
  ]);
  const rows = table.getByRole('row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText('claude-sonnet-4');
  await expect(rows.nth(1)).toContainText('$0.13');
  await expect(rows.nth(2)).toContainText('claude-haiku-4');
  await expect(rows.nth(2)).toContainText('$0.02');
  expect(errors).toEqual([]);
});

test('provider not connected warns and links to the model providers', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  await setStatus(request, 'provider_not_connected');
  const panel = await openOverview(page);
  const model = panel.getByRole('region', { name: 'Current model' });
  await expect(model.getByRole('status')).toContainText("Anthropic isn't connected");
  await expect(model.getByRole('link', { name: 'Connect Anthropic' })).toHaveAttribute(
    'href',
    PROVIDERS_HREF,
  );
  expect(errors).toEqual([]);
});

test('a provider that needs sign-in offers Sign in again', async ({ page, request }) => {
  await setStatus(request, 'provider_needs_reauth');
  const panel = await openOverview(page);
  const model = panel.getByRole('region', { name: 'Current model' });
  await expect(model.getByRole('link', { name: 'Sign in again' })).toHaveAttribute(
    'href',
    PROVIDERS_HREF,
  );
});

test('a model that is no longer available moves focus to the model picker', async ({
  page,
  request,
}) => {
  await setStatus(request, 'model_not_allowed');
  const panel = await openOverview(page);
  const model = panel.getByRole('region', { name: 'Current model' });
  await expect(model.getByRole('status')).toContainText('Model no longer available, pick another');
  await model.getByRole('button', { name: 'Choose a model' }).click();
  await expect(panel.getByRole('combobox', { name: 'Model' })).toBeFocused();
});

const AUTH = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const AGENT_BUDGET_URL = `${MOCK_URL}/v1/agents/${AGENT_A_ID}/budget`;

async function budgetSection(page: Page): Promise<Locator> {
  const panel = await openOverview(page);
  const section = panel.getByRole('region', { name: 'Spend limits' });
  await expect(section).toBeVisible();
  return section;
}

function stat(section: Locator, label: string): Locator {
  return section.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd[1]');
}

test('spend limits show the server default, limits and spend', async ({ page }) => {
  const errors = collectPageErrors(page);
  const section = await budgetSection(page);
  await expect(stat(section, 'Limits from')).toHaveText('Server default');
  await expect(stat(section, 'Daily limit')).toHaveText('$5.00');
  await expect(stat(section, 'Monthly limit')).toHaveText('$50.00');
  await expect(stat(section, 'Spent today')).toHaveText('$0.02');
  await expect(stat(section, 'Spent this month')).toHaveText('$0.15');
  await expect(section.getByRole('button', { name: 'Use default' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the user default shows as the source of the limits', async ({ page, request }) => {
  const put = await request.put(`${MOCK_URL}/v1/me/agent-budget-default`, {
    headers: AUTH,
    data: { daily_usd_micros: 2_000_000, monthly_usd_micros: null, expected_version: 0 },
  });
  expect(put.ok()).toBe(true);
  const section = await budgetSection(page);
  await expect(stat(section, 'Limits from')).toHaveText('Your default');
  await expect(stat(section, 'Daily limit')).toHaveText('$2.00');
  await expect(stat(section, 'Monthly limit')).toHaveText('No limit');
});

test('editing saves the agent own limits, Use default removes them', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  const section = await budgetSection(page);
  await section.getByRole('button', { name: 'Edit limits' }).click();
  const form = section.getByRole('form', { name: 'Edit spend limits' });
  await form.getByLabel('Daily limit (USD)').fill('1.50');
  await form.getByRole('checkbox', { name: 'No monthly limit' }).check();
  await form.getByRole('button', { name: 'Save limits' }).click();
  await expect(stat(section, 'Limits from')).toHaveText('Set for this agent');
  await expect(stat(section, 'Daily limit')).toHaveText('$1.50');
  await expect(stat(section, 'Monthly limit')).toHaveText('No limit');
  const saved = await request.get(AGENT_BUDGET_URL, { headers: AUTH });
  expect(await saved.json()).toMatchObject({
    daily_usd_micros: 1_500_000,
    monthly_usd_micros: null,
    source: 'agent',
    version: 1,
  });
  await section.getByRole('button', { name: 'Use default' }).click();
  await expect(stat(section, 'Limits from')).toHaveText('Server default');
  await expect(stat(section, 'Daily limit')).toHaveText('$5.00');
  await expect(section.getByRole('button', { name: 'Use default' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('an invalid amount is refused before anything is saved', async ({ page, request }) => {
  const section = await budgetSection(page);
  await section.getByRole('button', { name: 'Edit limits' }).click();
  const form = section.getByRole('form', { name: 'Edit spend limits' });
  await form.getByLabel('Daily limit (USD)').fill('abc');
  await form.getByRole('button', { name: 'Save limits' }).click();
  await expect(form.getByRole('alert')).toBeVisible();
  const read = await request.get(AGENT_BUDGET_URL, { headers: AUTH });
  expect(await read.json()).toMatchObject({ source: 'deployment_default', version: 0 });
});

for (const [name, size] of [
  ['desktop', undefined],
  ['720px and narrower', NARROW],
] as const) {
  test(`axe: Overview tab with a warning, ${name}`, async ({ page, request }) => {
    const errors = collectPageErrors(page);
    if (size) await page.setViewportSize(size);
    await setStatus(request, 'provider_not_connected');
    const panel = await openOverview(page);
    await expect(panel.getByRole('region', { name: 'Usage by model' })).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Connect Anthropic' })).toBeVisible();
    await expectNoSeriousViolations(page, PANEL_ROOT);
    expect(errors).toEqual([]);
  });
}
