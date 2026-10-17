import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const PANEL_NAME = `@${AGENT_HANDLE} details`;
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const PINNED_VERSION = 4;
const OPENAI_LABEL = 'GPT-4o';
const ANTHROPIC_LABEL = 'Claude Sonnet 4';
const LLAMA_MODEL = 'meta-llama/llama-3.1-70b-instruct';
const UNAVAILABLE_TEXT =
  'That model is no longer available for your account. Choose another model.';
const SONNET_LABEL = 'Claude Sonnet 4';
const UNPINNED_LABEL = 'Platform default (not pinned)';
const RAIL_BADGE = 'nav[aria-label=Agents] .rail-item-model';
const DEFAULT_BADGE = 'Default model';
const NO_MODELS_TEXT = 'No models are available right now. This agent uses the platform default.';
const NOT_LISTED_TEXT = /isn't in the current list/;
const UNAVAILABLE_LABEL = 'gpt-4o (unavailable)';
const SAVE_BUTTON = 'Save model';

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
  await expect(page.locator('.chat-header-model')).toBeVisible();
}

/** Opens the agent panel from the header model badge; returns the Model select. */
async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-model').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  return page.getByRole('combobox', { name: 'Model' });
}

/** The Model section (the Notifications section has its own status line and options). */
function modelRegion(page: Page): Locator {
  return page.getByRole('region', { name: `Model for @${AGENT_HANDLE}` });
}

/** The Model section's status line. */
function modelStatus(page: Page): Locator {
  return modelRegion(page).locator('.settings-status');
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

async function seed(
  request: APIRequestContext,
  data: { models?: 'ok' | 'empty' | 'large'; pinned?: boolean },
): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data });
  expect(response.ok()).toBe(true);
}

/** Opens the combobox and clicks the option whose name starts with the label. */
async function chooseOption(page: Page, select: Locator, label: string): Promise<void> {
  await select.click();
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await page.getByRole('option', { name: new RegExp(`^${escaped}`) }).click();
}

/** Clicks Save and confirms (a pin needs confirmation; unpinning saves directly). */
async function saveModel(page: Page, confirm: boolean): Promise<void> {
  await page.getByRole('button', { name: SAVE_BUTTON }).click();
  if (confirm) await page.getByRole('button', { name: 'Confirm and save' }).click();
}

async function pickAndSave(page: Page, select: Locator, label: string): Promise<void> {
  await chooseOption(page, select, label);
  await saveModel(page, label !== UNPINNED_LABEL);
}

function successTests(): void {
  test('opens from the header badge showing the pinned model', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const select = await openPanel(page);
    await expect(page.getByRole('heading', { name: `Model for @${AGENT_HANDLE}` })).toBeVisible();
    await expect(select).toHaveValue(OPENAI_LABEL);
    await expectBadges(page, 'gpt-4o');
    expect(errors).toEqual([]);
  });

  test('saves a picked model and updates both badges', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const select = await openPanel(page);
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await pickAndSave(page, select, SONNET_LABEL);
    const body = (await put).postDataJSON() as { expected_version: number; acknowledge?: boolean };
    expect(body.expected_version).toBe(PINNED_VERSION);
    expect(body.acknowledge).toBe(true);
    await expect(modelStatus(page)).toHaveText('Model saved.');
    await expectBadges(page, 'claude-sonnet-4');
    expect(errors).toEqual([]);
  });
}

function unpinTest(): void {
  test('unpins back to the default model', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    const select = await openPanel(page);
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await pickAndSave(page, select, UNPINNED_LABEL);
    expect((await put).postDataJSON()).toEqual({
      provider: '',
      model: '',
      expected_version: PINNED_VERSION,
    });
    await expect(modelStatus(page)).toHaveText('Model unpinned.');
    await expect(select).toHaveValue(UNPINNED_LABEL);
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeHidden();
    await expectBadges(page, DEFAULT_BADGE);
    expect(errors).toEqual([]);
  });
}

function emptyUnpinnedTest(): void {
  test('offers only the platform default for an unpinned agent', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'empty', pinned: false });
    await signIn(page);
    const select = await openPanel(page);
    await select.click();
    const options = modelRegion(page).getByRole('option');
    await expect(options).toHaveCount(1);
    await expect(options).toHaveText(UNPINNED_LABEL);
    await expect(select).toHaveValue(UNPINNED_LABEL);
    await expect(page.getByText(NO_MODELS_TEXT)).toBeVisible();
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeHidden();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectBadges(page, DEFAULT_BADGE);
    expect(errors).toEqual([]);
  });
}

function emptyPinnedTest(): void {
  test('flags a pinned model missing from the empty list', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'empty' });
    await signIn(page);
    const select = await openPanel(page);
    await expect(select).toHaveValue(UNAVAILABLE_LABEL);
    await select.click();
    await expect(page.getByRole('option', { name: UNAVAILABLE_LABEL })).toHaveCount(1);
    await expect(page.getByText(NOT_LISTED_TEXT)).toBeVisible();
    await expect(page.getByText(NO_MODELS_TEXT)).toHaveCount(0);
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
    await expect(select).toHaveValue(ANTHROPIC_LABEL);
    await expectBadges(page, 'claude-sonnet-4');
    // Save is shown only while the selection is dirty, and the winning agent leaves it clean.
    await expect(page.getByRole('button', { name: 'Save model' })).toBeHidden();
    expect(errors).toEqual([]);
  });

  test('reverts and shows an inline error after a 422', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await setOutcome(request, 'eval');
    await signIn(page);
    const select = await openPanel(page);
    await pickAndSave(page, select, SONNET_LABEL);
    await expect(page.getByRole('alert')).toContainText('needs a passing evaluation');
    await expect(select).toHaveValue(OPENAI_LABEL);
    await expectBadges(page, 'gpt-4o');
    expect(errors).toEqual([]);
  });
}

function largeSearchTest(): void {
  test('searches, picks by keyboard, confirms and saves', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'large' });
    await signIn(page);
    const select = await openPanel(page);
    await select.fill('llama');
    await expect(page.getByRole('group', { name: 'openrouter' })).toBeVisible();
    await expect(page.getByRole('option').first()).toContainText(LLAMA_MODEL);
    await select.press('ArrowDown');
    await select.press('ArrowUp');
    await select.press('Enter');
    await expect(select).toHaveValue('llama-3.1-70b-instruct');
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await saveModel(page, true);
    const body = (await put).postDataJSON() as { model: string; acknowledge?: boolean };
    expect(body).toMatchObject({ model: LLAMA_MODEL, acknowledge: true });
    await expect(modelStatus(page)).toHaveText('Model saved.');
    await expectBadges(page, LLAMA_MODEL);
    expect(errors).toEqual([]);
  });
}

function largeUnavailableTest(): void {
  test('shows an inline error and keeps the model when it is no longer available', async ({
    page,
    request,
  }) => {
    await seed(request, { models: 'large' });
    await signIn(page);
    const select = await openPanel(page);
    await select.fill('llama');
    await select.press('Enter');
    await seed(request, { models: 'ok' });
    await saveModel(page, true);
    await expect(page.getByRole('alert')).toHaveText(UNAVAILABLE_TEXT);
    await expect(select).toHaveValue(OPENAI_LABEL);
    await expectBadges(page, 'gpt-4o');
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
  test.describe('unpin', unpinTest);
  test.describe('empty model list', () => {
    emptyUnpinnedTest();
    emptyPinnedTest();
  });
  test.describe('failure', failureTests);
  test.describe('large catalogue', () => {
    largeSearchTest();
    largeUnavailableTest();
  });
});
