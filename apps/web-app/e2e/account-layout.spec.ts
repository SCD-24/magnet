import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectNoSeriousViolations } from './support/a11y';
import {
  configureWebSearch,
  openSettings,
  resetWebSearchMock,
  SETTINGS_PAGE,
} from './support/webSearch';

/** Widest viewport that is still one column, and the first with two. */
const ONE_COLUMN = { width: 1439, height: 900 };
const TWO_COLUMNS = { width: 1440, height: 900 };
const WIDE = { width: 1920, height: 1080 };
const PHONE = { width: 390, height: 844 };
/** Sub-pixel slack when comparing layout positions. */
const PIXEL_SLACK = 1;
const CARD_CAP = 720;
const MIN_COLUMN_CARD = 600;
const MIN_TOUCH_TARGET = 44;
const MAX_CLOSED_ROW = 72;

const BLANK = {
  connected: false,
  authKind: null,
  keyHint: null,
  status: null,
  connectedAt: null,
  hasApiKey: false,
  hasSubscription: false,
  authMode: null,
  subscriptionAvailable: false,
};
/** Anthropic by subscription, OpenAI not connected, OpenRouter by key, Gemini not connected. */
const PROVIDERS = [
  {
    ...BLANK,
    provider: 'anthropic',
    connected: true,
    authKind: 'subscription',
    status: 'active',
    hasSubscription: true,
  },
  { ...BLANK, provider: 'openai' },
  {
    ...BLANK,
    provider: 'openrouter',
    connected: true,
    authKind: 'api_key',
    keyHint: 'k9x2',
    status: 'active',
    hasApiKey: true,
  },
  { ...BLANK, provider: 'gemini' },
];

resetWebSearchMock();

/** Serves the four rows above on top of the mock's listing (which has no providers). */
async function serveProviders(page: Page): Promise<void> {
  await page.route('**/v1/model-providers', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { providers: unknown[] };
    return route.fulfill({ response, json: { ...body, providers: PROVIDERS } });
  });
}

async function openAccount(
  page: Page,
  viewport: { width: number; height: number },
): Promise<Locator> {
  await page.setViewportSize(viewport);
  await serveProviders(page);
  const settings = await openSettings(page);
  await expect(settings.locator('#model-providers').getByRole('listitem')).toHaveCount(4);
  await expect(settings.locator('#decisions')).toBeVisible();
  await expect(settings.locator('#secrets')).toBeVisible();
  return settings;
}

async function box(
  locator: Locator,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  if (!found) throw new Error('element has no box');
  return found;
}

function hasHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate((selector) => {
    const el = document.querySelector(selector) as HTMLElement;
    return el.scrollWidth > el.clientWidth;
  }, SETTINGS_PAGE);
}

test('at 1440px the providers and decisions sit side by side and the secrets span both', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, TWO_COLUMNS);
  const providers = await box(settings.locator('#model-providers'));
  const decisions = await box(settings.locator('#decisions'));
  const secrets = await box(settings.locator('#secrets'));
  expect(Math.abs(providers.y - decisions.y)).toBeLessThanOrEqual(PIXEL_SLACK);
  expect(decisions.x).toBeGreaterThan(providers.x + providers.width - PIXEL_SLACK);
  expect(secrets.width).toBeGreaterThanOrEqual(providers.width + decisions.width);
  expect(await hasHorizontalScroll(page)).toBe(false);
});

test('at 1439px everything is one column, cards stop at 720px and the secrets are wider', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, ONE_COLUMN);
  const providers = await box(settings.locator('#model-providers'));
  const decisions = await box(settings.locator('#decisions'));
  const secrets = await box(settings.locator('#secrets'));
  expect(Math.abs(providers.x - decisions.x)).toBeLessThanOrEqual(PIXEL_SLACK);
  expect(decisions.y).toBeGreaterThan(providers.y + providers.height - PIXEL_SLACK);
  expect(providers.width).toBeLessThanOrEqual(CARD_CAP + PIXEL_SLACK);
  expect(decisions.width).toBeLessThanOrEqual(CARD_CAP + PIXEL_SLACK);
  expect(secrets.width).toBeGreaterThan(providers.width);
  expect(await hasHorizontalScroll(page)).toBe(false);
});

test('at 1920px there is no horizontal scroll and both column cards are wide enough', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, WIDE);
  expect(await hasHorizontalScroll(page)).toBe(false);
  expect((await box(settings.locator('#model-providers'))).width).toBeGreaterThanOrEqual(
    MIN_COLUMN_CARD,
  );
  expect((await box(settings.locator('#decisions'))).width).toBeGreaterThanOrEqual(MIN_COLUMN_CARD);
});

test('closed key rows without a note are one line and no key field is in the page', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, WIDE);
  // The key rows hold no field while closed (the Secrets form has its own masked input).
  expect(await settings.locator('.account-row input').count()).toBe(0);
  for (const row of await settings.locator('.account-row:not(:has(.account-row-detail))').all()) {
    expect((await box(row)).height).toBeLessThanOrEqual(MAX_CLOSED_ROW);
  }
});

test('on a phone: one column, no horizontal scroll, Add key is at least 44px tall', async ({
  page,
  request,
}) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, PHONE);
  expect(await hasHorizontalScroll(page)).toBe(false);
  const providers = await box(settings.locator('#model-providers'));
  const decisions = await box(settings.locator('#decisions'));
  expect(Math.abs(providers.x - decisions.x)).toBeLessThanOrEqual(PIXEL_SLACK);
  for (const button of await settings.getByRole('button', { name: /^Add key/ }).all()) {
    expect((await box(button)).height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
  }
});

test('axe finds nothing serious at 1440px with an entry open', async ({ page, request }) => {
  await configureWebSearch(request, { available: true });
  const settings = await openAccount(page, TWO_COLUMNS);
  await settings
    .locator('#model-providers')
    .getByRole('button', { name: /^Add key/ })
    .first()
    .click();
  await expect(settings.getByLabel('API key')).toBeFocused();
  await expectNoSeriousViolations(page, SETTINGS_PAGE);
});
