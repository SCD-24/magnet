import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/** Handles of the fixture agents served by the mock API (the second needs seeding). */
const FIRST_HANDLE = 'triage-bot';
const SECOND_HANDLE = 'second-bot';
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const PANEL_NAME = `@${FIRST_HANDLE} details`;
const SAVE = 'Save notification settings';
const TWO_AGENTS = 'two';

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Signs in through the stubbed OIDC provider, opens the panel from the header toggle. */
async function openPanel(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
  await page.locator('.chat-header-toggle').click();
  await expect(page.getByRole('complementary', { name: PANEL_NAME })).toBeVisible();
}

function notifications(page: Page, handle: string) {
  return page.getByRole('region', { name: `Notifications for @${handle}` });
}

async function seedAgents(request: APIRequestContext, agents: 'one' | 'two'): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agents } });
  expect(response.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('shows the section below Model with the agent values', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openPanel(page);
  const model = page.getByRole('region', { name: `Model for @${FIRST_HANDLE}` });
  const section = notifications(page, FIRST_HANDLE);
  await expect(
    section.getByRole('heading', { name: `Notifications for @${FIRST_HANDLE}` }),
  ).toBeVisible();
  const modelBox = await model.boundingBox();
  const sectionBox = await section.boundingBox();
  expect((sectionBox?.y ?? 0) > (modelBox?.y ?? 0)).toBe(true);
  await expect(section.getByLabel('From', { exact: true })).toHaveValue('22:00');
  await expect(section.getByLabel('To', { exact: true })).toHaveValue('07:00');
  await expect(section.getByLabel('Time zone')).toHaveValue('Europe/Paris');
  await expect(section.getByLabel('Batch notifications every')).toHaveValue('900');
  expect(errors).toEqual([]);
});

test('edits and saves', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openPanel(page);
  const section = notifications(page, FIRST_HANDLE);
  await expect(section.getByLabel('From', { exact: true })).toBeEnabled();
  await section.getByLabel('From', { exact: true }).fill('23:30');
  await section.getByLabel('Batch notifications every').selectOption('1800');
  const put = page.waitForRequest(
    (req) => req.method() === 'PUT' && /\/notification-prefs$/.test(req.url()),
  );
  await section.getByRole('button', { name: SAVE }).click();
  expect((await put).postDataJSON()).toEqual({
    quietStartMin: 1410,
    quietEndMin: 420,
    timezone: 'Europe/Paris',
    batchWindowSecs: 1800,
  });
  await expect(section.getByRole('status')).toHaveText('Saved.');
  await expect(section.getByLabel('From', { exact: true })).toHaveValue('23:30');
  expect(errors).toEqual([]);
});

test('switching agent shows that agent’s own values', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  await seedAgents(request, TWO_AGENTS);
  await openPanel(page);
  await expect(notifications(page, FIRST_HANDLE).getByLabel('From', { exact: true })).toHaveValue(
    '22:00',
  );
  await page
    .getByRole('navigation', { name: 'Agents' })
    .getByRole('button', { name: `@${SECOND_HANDLE}` })
    .click();
  const section = notifications(page, SECOND_HANDLE);
  await expect(section.getByLabel('From', { exact: true })).toHaveValue('01:00');
  await expect(section.getByLabel('To', { exact: true })).toHaveValue('02:00');
  await expect(section.getByLabel('Time zone')).toHaveValue('Asia/Tokyo');
  await expect(section.getByLabel('Batch notifications every')).toHaveValue('3600');
  expect(errors).toEqual([]);
});
