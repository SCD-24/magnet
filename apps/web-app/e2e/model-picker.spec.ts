import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { expectNoViolations, signIn } from './support/a11y';
import { pickProviderModel } from './support/providerModel';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

const PANEL_NAME = `@${AGENT_HANDLE} details`;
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
const UNAVAILABLE_LABEL = 'OpenAI (unavailable)';
const SAVE_BUTTON = 'Save model';

type Outcome = 'ok' | 'conflict';

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openPanel(page: Page): Promise<Locator> {
  await page.locator('.chat-header-model').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
  return page.getByRole('combobox', { name: 'Model' });
}

function modelRegion(page: Page): Locator {
  return page.getByRole('region', { name: `Model for @${AGENT_HANDLE}` });
}

function modelStatus(page: Page): Locator {
  return modelRegion(page).locator('.settings-status');
}

async function setOutcome(request: APIRequestContext, outcome: Outcome): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/outcome`, { data: { outcome } });
  expect(response.ok()).toBe(true);
}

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

function providerField(page: Page): Locator {
  return modelRegion(page).getByRole('combobox', { name: 'Provider' });
}

async function chooseProvider(page: Page, name: string): Promise<void> {
  await providerField(page).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function saveModel(page: Page): Promise<void> {
  await page.getByRole('button', { name: SAVE_BUTTON }).click();
}

async function unpinAndSave(page: Page): Promise<void> {
  await chooseProvider(page, UNPINNED_LABEL);
  await saveModel(page);
}

function successTests(): void {
  test('opens from the header badge showing the pinned model', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await expect(page.getByRole('heading', { name: `Model for @${AGENT_HANDLE}` })).toBeVisible();
    await expect(select).toHaveValue(OPENAI_LABEL);
    await expectBadges(page, 'gpt-4o');
    expect(errors).toEqual([]);
  });

  test('saves a picked model and updates both badges', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.locator('.chat-header-model'));
    await openPanel(page);
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await pickProviderModel(page, modelRegion(page), 'Anthropic', SONNET_LABEL);
    await saveModel(page);
    const body = (await put).postDataJSON() as { expected_version: number; acknowledge?: boolean };
    expect(body.expected_version).toBe(PINNED_VERSION);
    expect(body.acknowledge).toBeUndefined();
    await expect(modelStatus(page)).toHaveText('Model saved.');
    await expectBadges(page, 'claude-sonnet-4');
    expect(errors).toEqual([]);
  });

  test('a provider without a model cannot be saved, and going back restores the model', async ({
    page,
  }) => {
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await expect(providerField(page)).toHaveValue('OpenAI');
    await chooseProvider(page, 'Anthropic');
    await expect(select).toHaveValue('');
    await expect(select).toHaveAccessibleDescription(/Choose a model for this provider/);
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeDisabled();
    await expectNoViolations(page, '#model-select-fields');
    await chooseProvider(page, 'OpenAI');
    await expect(select).toHaveValue(OPENAI_LABEL);
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeHidden();
  });
}

function unpinTest(): void {
  test('unpins back to the default model', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await unpinAndSave(page);
    expect((await put).postDataJSON()).toEqual({
      provider: '',
      model: '',
      expected_version: PINNED_VERSION,
    });
    await expect(modelStatus(page)).toHaveText('Model unpinned.');
    await expect(providerField(page)).toHaveValue(UNPINNED_LABEL);
    await expect(select).toBeDisabled();
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeHidden();
    await expectBadges(page, DEFAULT_BADGE);
    expect(errors).toEqual([]);
  });
}

function emptyUnpinnedTest(): void {
  test('offers only the platform default for an unpinned agent', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'empty', pinned: false });
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await expect(select).toBeDisabled();
    await providerField(page).click();
    const options = modelRegion(page).getByRole('option');
    await expect(options).toHaveCount(1);
    await expect(options).toHaveText(UNPINNED_LABEL);
    await expect(providerField(page)).toHaveValue(UNPINNED_LABEL);
    await expect(page.getByText(NO_MODELS_TEXT)).toBeVisible();
    await expect(page.getByRole('button', { name: SAVE_BUTTON })).toBeHidden();
    await expect(modelRegion(page).getByRole('alert')).toHaveCount(0);
    await expectBadges(page, DEFAULT_BADGE);
    expect(errors).toEqual([]);
  });
}

function emptyPinnedTest(): void {
  test('flags a pinned model missing from the empty list', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'empty' });
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await expect(select).toHaveValue('gpt-4o');
    await expect(providerField(page)).toHaveValue(UNAVAILABLE_LABEL);
    await providerField(page).click();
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
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await unpinAndSave(page);
    await expect(page.getByText(/changed elsewhere/)).toBeVisible();
    await expect(select).toHaveValue(ANTHROPIC_LABEL);
    await expectBadges(page, 'claude-sonnet-4');
    await expect(page.getByRole('button', { name: 'Save model' })).toBeHidden();
    expect(errors).toEqual([]);
  });
}

function largeSearchTest(): void {
  test('searches, picks by keyboard and saves', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await seed(request, { models: 'large' });
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await providerField(page).fill('openrouter');
    await providerField(page).press('Enter');
    await select.fill('llama');
    await expect(page.getByRole('option').first()).toContainText(LLAMA_MODEL);
    await select.press('ArrowDown');
    await select.press('ArrowUp');
    await select.press('Enter');
    await expect(select).toHaveValue('llama-3.1-70b-instruct');
    const put = page.waitForRequest((req) => req.method() === 'PUT' && /\/model$/.test(req.url()));
    await saveModel(page);
    const body = (await put).postDataJSON() as { model: string; acknowledge?: boolean };
    expect(body.model).toBe(LLAMA_MODEL);
    expect(body.acknowledge).toBeUndefined();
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
    await signIn(page, (p) => p.locator('.chat-header-model'));
    const select = await openPanel(page);
    await chooseProvider(page, 'OpenRouter');
    await select.fill('llama');
    await select.press('Enter');
    await seed(request, { models: 'ok' });
    await saveModel(page);
    await expect(modelRegion(page).getByRole('alert')).toHaveText(UNAVAILABLE_TEXT);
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
