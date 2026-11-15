import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';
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
