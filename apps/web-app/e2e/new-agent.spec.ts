import { expect, test, type Locator, type Page } from '@playwright/test';
import { signIn } from './support/a11y';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

const SHORTCUT = process.platform === 'darwin' ? 'Meta+n' : 'Control+n';
const MOBILE_VIEWPORT = { width: 390, height: 844 };

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function modal(page: Page) {
  return page.getByRole('dialog', { name: 'New agent' });
}

async function pickDevRole(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'New agent' }).click();
  await chooseDevRole(page);
}

async function chooseDevRole(page: Page): Promise<void> {
  await expect(modal(page)).toBeVisible();
  await expect(modal(page).getByRole('button', { name: 'Create' })).toBeDisabled();
  await modal(page).getByRole('radio', { name: /Dev/ }).click();
  await expect(modal(page).getByLabel('Handle')).toHaveValue('dev-agent');
  await expect(modal(page).getByLabel('Title (optional)')).toHaveValue('Developer');
}

const DEV_AGENT_BODY = {
  handle: 'dev-agent',
  template: 'dev',
  title: 'Developer',
  provider: 'anthropic',
  model: 'claude-sonnet-4',
};

function happyPathTests(): void {
  test('creates an agent from a definition and opens its chat with the composer focused', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await signIn(page, (p) => p.getByLabel('Message'));
    await pickDevRole(page);
    const create = modal(page).getByRole('button', { name: 'Create' });
    await expect(create).toBeEnabled();
    await create.click();
    await expect(modal(page)).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Agents' })).toContainText('@dev-agent');
    await expect(page.getByLabel('Message')).toBeFocused();
    const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
    expect(created.bodies).toEqual([DEV_AGENT_BODY]);
    expect(errors).toEqual([]);
  });
}

function modelTests(): void {
  test.describe('on a phone', () => {
    test.use({ viewport: MOBILE_VIEWPORT });
    test('blocks Create until the chosen provider has a model', async ({ page, request }) => {
      await signIn(page, (p) => p.getByLabel('Message'));
      await page.getByLabel('Message').blur();
      await page.keyboard.press(SHORTCUT);
      await chooseDevRole(page);
      const create = modal(page).getByRole('button', { name: 'Create' });
      const [provider, model] = ['Provider', 'Model'].map((name) =>
        modal(page).getByRole('combobox', { name }),
      ) as [Locator, Locator];
      const [top, bottom] = [await provider.boundingBox(), await model.boundingBox()];
      expect(bottom!.y).toBeGreaterThan(top!.y + top!.height);
      await provider.click();
      await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
      await expect(model).toHaveAccessibleDescription('Choose a model for this provider.');
      await expect(create).toBeDisabled();
      await model.click();
      await page.getByRole('option', { name: /^GPT-4o/ }).click();
      await create.click();
      await expect(modal(page)).toHaveCount(0);
      const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
      expect(created.bodies).toEqual([{ ...DEV_AGENT_BODY, provider: 'openai', model: 'gpt-4o' }]);
    });
  });
}

function keyboardTests(): void {
  test('opens from the keyboard shortcut and moves between definitions with the arrow keys', async ({
    page,
  }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    await page.getByLabel('Message').blur();
    await page.keyboard.press(SHORTCUT);
    await expect(modal(page)).toBeVisible();
    const first = modal(page).getByRole('radio').first();
    await expect(first).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(modal(page).getByRole('radio', { name: /Coordinator/ })).toBeChecked();
    await expect(modal(page).getByRole('radio', { name: /Coordinator/ })).toBeFocused();
  });
}

function errorTests(): void {
  test('shows an inline error for a taken handle and keeps what you entered', async ({ page }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    await page.getByRole('button', { name: 'New agent' }).click();
    await modal(page).getByRole('radio', { name: /QA/ }).click();
    await modal(page).getByLabel('Title (optional)').fill('Bug hunter');
    await modal(page).getByLabel('Handle').fill(AGENT_HANDLE);
    await expect(modal(page).getByRole('alert').first()).toContainText(
      'already one of your agents',
    );
    await expect(modal(page).getByRole('button', { name: 'Create' })).toBeDisabled();
  });
}

function conflictTests(): void {
  test('keeps the form when the server answers 409', async ({ page }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    await page.route('**/v1/agents', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'handle_taken' }),
      });
    });
    await page.getByRole('button', { name: 'New agent' }).click();
    await modal(page)
      .getByRole('radio', { name: /Product manager/ })
      .click();
    await modal(page).getByLabel('Title (optional)').fill('Planner');
    await modal(page).getByRole('button', { name: 'Create' }).click();
    await expect(modal(page).getByRole('alert').first()).toContainText('already taken');
    await expect(modal(page).getByLabel('Handle')).toHaveValue('pm-agent');
    await expect(modal(page).getByLabel('Title (optional)')).toHaveValue('Planner');
    await expect(modal(page).getByRole('radio', { name: /Product manager/ })).toBeChecked();
  });
}

function cancelTests(): void {
  test('Escape cancels and returns focus to the sidebar button', async ({ page, request }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    const open = page.getByRole('button', { name: 'New agent' });
    await open.click();
    await expect(modal(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modal(page)).toHaveCount(0);
    await expect(open).toBeFocused();
    const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
    expect(created.bodies).toEqual([]);
  });

  test('Cancel closes the modal without creating an agent', async ({ page, request }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    await page.getByRole('button', { name: 'New agent' }).click();
    await modal(page)
      .getByRole('radio', { name: /Design/ })
      .click();
    await modal(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(modal(page)).toHaveCount(0);
    const created = await (await request.get(`${MOCK_URL}/__mock/created`)).json();
    expect(created.bodies).toEqual([]);
  });
}

function narrowTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('is a full-screen sheet under 720px', async ({ page }) => {
    await signIn(page, (p) => p.getByLabel('Message'));
    await page.getByLabel('Message').blur();
    await page.keyboard.press(SHORTCUT);
    await expect(modal(page)).toBeVisible();
    const box = await modal(page).boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(MOBILE_VIEWPORT.width - 1);
    expect(box?.height).toBeGreaterThanOrEqual(MOBILE_VIEWPORT.height - 1);
  });
}

test.describe('new agent', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.describe('happy path', happyPathTests);
  test.describe('model', modelTests);
  test.describe('keyboard', keyboardTests);
  test.describe('errors', errorTests);
  test.describe('conflict', conflictTests);
  test.describe('cancel', cancelTests);
  test.describe('on a narrow screen', narrowTests);
});
