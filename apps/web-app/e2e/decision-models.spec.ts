import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { expectNoViolations, signIn } from './support/a11y';
import { MOCK_URL } from './support/visual';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const FULLY_VISIBLE = 0.99;
const LIST_MOVES = [
  ['End', 1],
  ['Home', 1],
  ['ArrowDown', 12],
  ['ArrowUp', 9],
] as const;
const TOUCH_TARGET = 44;
const PIXEL_SLACK = 1;
const WARNING_GAP = 8;
const ROUTING = '**/v1/me/model-routing';

const field = (page: Page, name: string): Locator => page.getByRole('combobox', { name });
const list = (page: Page, name: string): Locator => page.getByRole('listbox', { name });

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

async function openDecisions(page: Page): Promise<string[]> {
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith('/model-routing')) {
      writes.push(request.postData() ?? '');
    }
  });
  await signIn(page);
  await page.goto('/settings/account');
  await expect(field(page, 'Balanced tier provider')).toHaveValue('Not set');
  await expect(page.getByText('Loading models…')).toHaveCount(0);
  return writes;
}

async function seedLongCatalogue(request: APIRequestContext): Promise<void> {
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { models: 'large' } });
  expect(seeded.ok()).toBe(true);
}

async function chooseProvider(page: Page, tier: string, name: string): Promise<void> {
  await field(page, `${tier} provider`).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not rendered');
  return box;
}

test('typing searches one tier, Enter picks without submitting, and Save sends the pick', async ({
  page,
}) => {
  const writes = await openDecisions(page);
  await chooseProvider(page, 'Balanced tier', 'Anthropic');
  const balanced = field(page, 'Balanced tier model');
  await expect(balanced).toHaveAccessibleDescription(/Choose a model for this provider/);
  await expect(page.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
  await expectNoViolations(page, '#decisions');
  await balanced.click();
  await page.keyboard.type('zzzz');
  await expect(balanced).toHaveValue('zzzz');
  await page.keyboard.press('Enter');
  await balanced.fill('sonnet');
  const first = list(page, 'Balanced tier model').getByRole('option').first();
  await expect(first).toContainText(/sonnet/i);
  await page.keyboard.press('Enter');
  await expect(balanced).toHaveValue(/sonnet/i);
  await expect(list(page, 'Balanced tier model')).toBeHidden();
  expect(writes).toEqual([]);
  const saved = page.waitForResponse(ROUTING);
  await page.getByRole('button', { name: 'Save decisions' }).click();
  await saved;
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!).tiers.balanced.model).toMatch(/sonnet/i);
});

test('Tab and Escape leave a search without changing the choice', async ({ page }) => {
  await openDecisions(page);
  const decider = field(page, 'Decider');
  const before = await decider.inputValue();
  await decider.click();
  await page.keyboard.type('jev');
  await page.keyboard.press('Escape');
  await expect(decider).toHaveValue(before);
  await decider.fill('jev');
  await page.keyboard.press('Tab');
  await expect(decider).toHaveValue(before);
  await expect(field(page, 'Fast tier provider')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
});

test('arrow keys keep the active option in view', async ({ page, request }) => {
  await seedLongCatalogue(request);
  await openDecisions(page);
  await chooseProvider(page, 'Balanced tier', 'OpenRouter');
  await field(page, 'Balanced tier model').click();
  await page.keyboard.press('End');
  const options = list(page, 'Balanced tier model');
  const active = options.locator('[data-active]');
  await expect(active).toHaveCount(1);
  const overflow = await options.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(overflow).toBeGreaterThan(0);
  expect(await options.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const [row, box] = [await boxOf(active), await boxOf(options)];
  expect(row.y).toBeGreaterThanOrEqual(box.y - PIXEL_SLACK);
  expect(row.y + row.height).toBeLessThanOrEqual(box.y + box.height + PIXEL_SLACK);
});

test('a list opened at the bottom of the window scrolls into view', async ({ page, request }) => {
  await page.setViewportSize(DESKTOP);
  await seedLongCatalogue(request);
  await openDecisions(page);
  const deep = field(page, 'Deep tier model');
  await deep.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  const before = await boxOf(deep);
  await deep.click();
  const options = list(page, 'Deep tier model');
  await expect(options).toBeInViewport({ ratio: FULLY_VISIBLE });
  const { height } = await boxOf(options);
  expect(before.y + before.height + height).toBeGreaterThan(DESKTOP.height);
  const active = options.locator('[data-active]');
  for (const [key, presses] of LIST_MOVES) {
    for (let press = 0; press < presses; press += 1) await page.keyboard.press(key);
    await expect(active, `${key} x${presses}`).toBeInViewport({ ratio: FULLY_VISIBLE });
  }
});

test('a saved model that is gone opens at the top with no active row', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESKTOP);
  await seedLongCatalogue(request);
  await page.route(ROUTING, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const routing = await response.json();
    const deep = { provider: 'openrouter', model: 'retired', status: 'model_unavailable' };
    await route.fulfill({ response, json: { ...routing, tiers: { ...routing.tiers, deep } } });
  });
  const writes = await openDecisions(page);
  const deep = field(page, 'Deep tier model');
  const options = list(page, 'Deep tier model');
  await deep.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await deep.click();
  await expect(options).toBeInViewport({ ratio: FULLY_VISIBLE });
  await page.keyboard.press('End');
  expect(await options.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await deep.click();
  await expect(options).toBeVisible();
  await expect(options.locator('[data-active]')).toHaveCount(0);
  expect(await options.evaluate((el) => el.scrollTop)).toBe(0);
  await page.keyboard.press('Enter');
  await expect(deep).toHaveValue('retired (not connected)');
  await expect(page.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
  expect(writes).toEqual([]);
});

test('the two fields stack on a phone and the open list has touch-sized rows', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await openDecisions(page);
  const provider = field(page, 'Balanced tier provider');
  const model = field(page, 'Balanced tier model');
  const [upper, lower] = [await boxOf(provider), await boxOf(model)];
  expect(lower.y).toBeGreaterThan(upper.y + upper.height);
  expect(lower.x).toBe(upper.x);
  await provider.click();
  const options = list(page, 'Balanced tier provider');
  await expect(options).toBeVisible();
  const box = await boxOf(options);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  const row = await boxOf(options.getByRole('option').first());
  expect(row.height).toBeGreaterThanOrEqual(TOUCH_TARGET - PIXEL_SLACK);
  await expectNoViolations(page, '#decisions');
  await options.getByRole('option').nth(1).click();
  await expect(options).toBeHidden();
  await expect(provider).not.toHaveValue('Not set');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});

test('the two fields sit side by side on a desktop', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await openDecisions(page);
  const provider = await boxOf(field(page, 'Balanced tier provider'));
  const model = await boxOf(field(page, 'Balanced tier model'));
  expect(model.y).toBe(provider.y);
  expect(model.x).toBeGreaterThanOrEqual(provider.x + provider.width);
});

test('the not connected warning sits directly under its own field', async ({ page }) => {
  await page.route(ROUTING, async (route) => {
    const response = await route.fetch();
    const routing = await response.json();
    routing.tiers.deep = { provider: 'gemini', model: 'opus', status: 'provider_disconnected' };
    await route.fulfill({ response, json: routing });
  });
  await openDecisions(page);
  const deep = field(page, 'Deep tier provider');
  await expect(deep).toHaveValue('Google Gemini (not connected)');
  await expect(field(page, 'Deep tier model')).toHaveValue('opus');
  await expect(deep).toHaveAccessibleDescription(/Not connected/);
  const [input, warning] = [
    await boxOf(deep),
    await boxOf(page.locator('#decisions').getByText(/^Not connected:/)),
  ];
  const gap = warning.y - (input.y + input.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(WARNING_GAP);
});
