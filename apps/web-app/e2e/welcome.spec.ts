import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function seedAgents(request: APIRequestContext, agents: 'none' | 'one'): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents } });
  expect(response.ok()).toBe(true);
}

/** Opens the app as a signed-in account that has no agents. */
async function openEmptyAccount(page: Page, request: APIRequestContext): Promise<void> {
  await seedAgents(request, 'none');
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Welcome to Magnet' })).toBeVisible();
}

function flowTests(): void {
  test('creates the first agent and focuses its composer', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await openEmptyAccount(page, request);
    await page.getByRole('button', { name: 'Create your first agent' }).click();
    const dialog = page.getByRole('dialog', { name: 'New agent' });
    await dialog.getByRole('radio', { name: /Coordinator/ }).click();
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Welcome to Magnet' })).toHaveCount(0);
    await expect(page.getByLabel('Message')).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('Escape closes the modal and returns focus to the button', async ({ page, request }) => {
    await openEmptyAccount(page, request);
    const open = page.getByRole('button', { name: 'Create your first agent' });
    await open.click();
    await expect(page.getByRole('dialog', { name: 'New agent' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(open).toBeFocused();
  });
}

function narrowTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('fits the welcome panel without horizontal scrolling', async ({ page, request }) => {
    await openEmptyAccount(page, request);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
    await expect(page.getByRole('button', { name: 'Create your first agent' })).toBeVisible();
  });
}

test.describe('first-run welcome', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.describe('flow', flowTests);
  test.describe('on a narrow screen', narrowTests);
});
