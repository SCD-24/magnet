import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;

type NewAccount = 'new' | 'new-failing';

/** Opens the app as a brand-new account, whose first agent the mock creates (or fails to create). */
async function openNewAccount(
  page: Page,
  request: APIRequestContext,
  agents: NewAccount,
): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents } });
  expect(response.ok()).toBe(true);
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  return errors;
}

function resetAround(): void {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
}

test.describe('first agent for a new account', () => {
  resetAround();

  test('opens straight into the Assistant chat with a greeting and no welcome panel', async ({
    page,
    request,
  }) => {
    const errors = await openNewAccount(page, request, 'new');
    await expect(page.getByText("Hi, I'm @e2e-user-agent, your assistant")).toBeVisible();
    await expect(page.getByRole('region', { name: 'Welcome to Magnet' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'What can you help me with?' })).toBeVisible();
    await expect(page.getByLabel('Message')).toBeFocused();
    const rail = page.getByRole('navigation', { name: /agents/i });
    await expect(rail.getByText('e2e-user-agent').first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('a starter chip fills the composer without sending', async ({ page, request }) => {
    await openNewAccount(page, request, 'new');
    await page.getByRole('button', { name: 'Help me plan my day.' }).click();
    await expect(page.getByLabel('Message')).toHaveValue('Help me plan my day.');
  });
});

test.describe('first agent setup failure', () => {
  resetAround();

  test('offers a retry when the setup failed and then opens the Assistant', async ({
    page,
    request,
  }) => {
    await openNewAccount(page, request, 'new-failing');
    await expect(page.getByRole('region', { name: 'Welcome to Magnet' })).toBeVisible();
    await expect(page.getByText(/could not set up your first agent automatically/)).toBeVisible();
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('region', { name: 'Welcome to Magnet' })).toHaveCount(0);
    await expect(page.getByLabel('Message')).toBeVisible();
    await expect(page.getByText('@e2e-user-agent is ready')).toBeVisible();
  });

  test('a failed setup still lets the user create an agent themselves', async ({
    page,
    request,
  }) => {
    await openNewAccount(page, request, 'new-failing');
    await page.getByRole('button', { name: 'Create your first agent' }).click();
    await expect(page.getByRole('dialog', { name: 'New agent' })).toBeVisible();
  });
});
