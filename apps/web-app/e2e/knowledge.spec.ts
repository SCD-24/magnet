import { expect, test, type APIRequestContext } from '@playwright/test';
import { signIn } from './support/a11y';
import { openSettingsPage } from './support/settings';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

const DEPLOYMENT_OPTION = "Use this deployment's model (mock-embedding-model)";
const OFF_OPTION = 'Off (keyword search only)';
const PIN_TITLE = 'House style';

/** Switches the knowledge routes of the mock on or off. */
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
    // The switch is controlled: it checks only once the trust call and the reload land, so wait
    // for that instead of the synchronous check that Playwright's check() makes after its click.
    await trust.click();
    await expect(trust).toBeChecked();
    await pins.getByRole('button', { name: `Remove ${PIN_TITLE}` }).click();
    await expect(trust).toHaveCount(0);
  });
});
