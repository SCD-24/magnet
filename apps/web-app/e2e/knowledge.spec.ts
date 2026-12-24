import { expect, test, type APIRequestContext } from '@playwright/test';
import { signIn } from './support/a11y';
import { openSettingsPage } from './support/settings';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

const DEPLOYMENT_OPTION = "Use this deployment's model (mock-embedding-model)";
const OFF_OPTION = 'Off (keyword search only)';
const PIN_TITLE = 'House style';

async function setKnowledge(request: APIRequestContext, on: boolean): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/knowledge`, { data: { on } });
  expect(response.ok()).toBe(true);
}

test.describe('Search and memory, and pinned knowledge', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
    await setKnowledge(request, true);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('the embedding choice is saved and kept on reload', async ({ page }) => {
    await signIn(page);
    await openSettingsPage(page, 'Account', 'account');
    const section = page.locator('#search-memory');
    await expect(section.getByRole('heading', { name: 'Search and memory' })).toBeVisible();
    await expect(section.getByRole('radio', { name: OFF_OPTION })).toBeChecked();
    await section.getByRole('radio', { name: DEPLOYMENT_OPTION }).check();
    await section.getByRole('button', { name: 'Save' }).click();
    await expect(section.getByRole('status')).toHaveText('Saved.');
    await page.reload();
    await expect(section.getByRole('radio', { name: DEPLOYMENT_OPTION })).toBeChecked();
  });

  test('choosing a provider lists live embedding models in a searchable picker', async ({
    page,
    request,
  }) => {
    const providerRow = (provider: string, authKind = 'api_key') => ({
      provider,
      connected: true,
      authKind,
      keyHint: '1234',
      status: 'active',
      connectedAt: '2026-01-01T00:00:00Z',
      hasApiKey: authKind === 'api_key',
      hasSubscription: authKind === 'subscription',
      authMode: authKind,
      subscriptionAvailable: false,
    });
    await request.post(`${MOCK_URL}/__mock/web-search`, {
      data: {
        providers: [
          providerRow('openai'),
          providerRow('openrouter'),
          providerRow('anthropic'),
          providerRow('gemini', 'subscription'),
        ],
      },
    });
    await signIn(page);
    await openSettingsPage(page, 'Account', 'account');
    const section = page.locator('#search-memory');
    await section.getByRole('radio', { name: 'My own model' }).check();
    const providerSelect = section.getByRole('combobox', { name: 'Provider' });
    await expect(providerSelect.locator('option')).toHaveText([
      'Choose a provider',
      'OpenAI',
      'OpenRouter',
    ]);
    await providerSelect.selectOption('openrouter');
    const modelInput = section.getByRole('combobox', { name: 'Model' });
    await modelInput.click();
    await expect(section.getByRole('option', { name: /Qwen3 Embedding 8B/ })).toBeVisible();
    await modelInput.fill('qwen');
    await section.getByRole('option', { name: /Qwen3 Embedding 8B/ }).click();
    await expect(modelInput).toHaveValue('qwen/qwen3-embedding-8b');
    await section.getByRole('button', { name: 'Save' }).click();
    await expect(section.getByRole('status')).toHaveText('Saved.');
    await page.reload();
    await expect(section.getByRole('radio', { name: 'My own model' })).toBeChecked();
    await expect(section.getByRole('combobox', { name: 'Model' })).toHaveValue(
      'qwen/qwen3-embedding-8b',
    );
  });

  test('a typed pin is added, trusted and removed in the agent panel', async ({ page }) => {
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const panel = page.getByRole('complementary', { name: `@${AGENT_HANDLE} details` });
    await expect(panel).toBeVisible();
    const pins = panel.getByRole('region', { name: /Pinned knowledge/ });
    await expect(pins).toBeVisible();
    await pins.getByLabel('Title', { exact: true }).fill(PIN_TITLE);
    await pins.getByLabel('Text', { exact: true }).fill('Use short sentences.');
    await pins.getByRole('button', { name: 'Pin text' }).click();
    const trust = pins.getByRole('checkbox', { name: `I trust this text: ${PIN_TITLE}` });
    await expect(trust).not.toBeChecked();
    await trust.click();
    await expect(trust).toBeChecked();
    await pins.getByRole('button', { name: `Remove ${PIN_TITLE}` }).click();
    await expect(trust).toHaveCount(0);
  });
});
