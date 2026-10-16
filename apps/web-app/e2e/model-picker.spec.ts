import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const PANEL_NAME = `@${AGENT_HANDLE} details`;
const MOCK_URL = 'http://localhost:4010';
const PINNED_VERSION = 4;
const OPENAI = JSON.stringify(['openai', 'gpt-4o']);
const ANTHROPIC = JSON.stringify(['anthropic', 'claude-sonnet-4']);
const SONNET_LABEL = 'Claude Sonnet 4';
const UNPINNED_LABEL = 'Platform default (not pinned)';
const RAIL_BADGE = 'nav[aria-label=Agents] .rail-item-model';

type Outcome = 'ok' | 'conflict' | 'eval';

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Signs in through the stubbed OIDC provider and waits for the chat header. */
async function signIn(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.chat-header-model')).toBeVisible();
}

/** Opens the agent panel from the header model badge; returns the Model select. */
async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-model').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  return page.getByRole('combobox', { name: 'Model' });
}

async function setOutcome(request: APIRequestContext, outcome: Outcome): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/outcome`, { data: { outcome } });
  expect(response.ok()).toBe(true);
}

/** Asserts the header badge and the rail badge both show the model id. */
async function expectBadges(page: Page, model: string): Promise<void> {
  await expect(page.getByRole('button', { name: `Model: ${model}` })).toBeVisible();
  await expect(page.locator(RAIL_BADGE)).toHaveText(model);
}

async function pickAndSave(page: Page, select: Locator, label: string): Promise<void> {
  await select.selectOption({ label });
  await page.getByRole('button', { name: 'Save model' }).click();
}

function successTests(): void {
  test('opens from the header badge showing the pinned model', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const select = await openPanel(page);
    await expect(page.getByRole('heading', { name: `Model for @${AGENT_HANDLE}` })).toBeVisible();
    await expect(select).toHaveValue(OPENAI);
    await expectBadges(page, 'gpt-4o');
    expect(errors).toEqual([]);
  });

  test('saves a picked model and updates both badges', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const select = await openPanel(page);
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await pickAndSave(page, select, SONNET_LABEL);
    const body = (await put).postDataJSON() as { expected_version: number };
    expect(body.expected_version).toBe(PINNED_VERSION);
    await expect(page.locator('.settings-status')).toHaveText('Model saved.');
    await expectBadges(page, 'claude-sonnet-4');
    expect(errors).toEqual([]);
  });
}

function failureTests(): void {
  test('applies the winning agent after a 409', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await setOutcome(request, 'conflict');
    await signIn(page);
    const select = await openPanel(page);
    await pickAndSave(page, select, UNPINNED_LABEL);
    await expect(page.getByText(/changed elsewhere/)).toBeVisible();
    await expect(select).toHaveValue(ANTHROPIC);
    await expectBadges(page, 'claude-sonnet-4');
    await expect(page.getByRole('button', { name: 'Save model' })).toBeDisabled();
    expect(errors).toEqual([]);
  });

  test('reverts and shows an inline error after a 422', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await setOutcome(request, 'eval');
    await signIn(page);
    const select = await openPanel(page);
    await pickAndSave(page, select, SONNET_LABEL);
    await expect(page.getByRole('alert')).toContainText('needs a passing evaluation');
    await expect(select).toHaveValue(OPENAI);
    await expectBadges(page, 'gpt-4o');
    expect(errors).toEqual([]);
  });
}

test.describe('model picker in the agent panel', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.describe('success', successTests);
  test.describe('failure', failureTests);
});
