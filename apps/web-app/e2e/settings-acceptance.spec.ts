import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { SETTINGS_ROWS } from '../src/settingsLink';
import { collectPageErrors, signIn } from './support/a11y';
import { MOCK_SETTINGS_PAGES, settingsLink, settingsNav } from './support/settings';
import { configureWebSearch, resetWebSearchMock } from './support/webSearch';
import { MENU_TRIGGER, MOCK_URL } from './support/visual';

const PHONE = { width: 375, height: 812 };
const PIXEL_SLACK = 1;
const MENU_ITEMS = ['Settings', /^Review/, 'Sign out'];
const DANGER_BUTTONS = '.button-danger, .button-danger-text';
const PRIMARY_BUTTONS = '.button-primary';

async function visit(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(settingsNav(page)).toBeVisible();
}

async function openDetails(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll('details').forEach((details) => (details.open = true));
  });
}

function sizesOf(page: Page, level: string): Promise<number[]> {
  return page.evaluate((tag) => {
    const visible = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
    return [...document.querySelectorAll(tag)]
      .filter(visible)
      .map((el) => parseFloat(getComputedStyle(el).fontSize));
  }, level);
}

async function expectHeadingOrder(page: Page): Promise<void> {
  const [h1, h2, h3] = [
    await sizesOf(page, 'h1'),
    await sizesOf(page, 'h2'),
    await sizesOf(page, 'h3'),
  ];
  if (h2.length > 0) expect(Math.min(...h1)).toBeGreaterThan(Math.max(...h2));
  if (h3.length > 0 && h2.length > 0) expect(Math.min(...h2)).toBeGreaterThan(Math.max(...h3));
  if (h3.length > 0 && h2.length === 0) expect(Math.min(...h1)).toBeGreaterThan(Math.max(...h3));
}

function rowsMixDangerAndPrimary(page: Page): Promise<boolean> {
  return page.evaluate(
    ([danger, primary]) =>
      [...document.querySelectorAll(danger as string)].some((button) =>
        [...(button.parentElement?.children ?? [])].some((sibling) =>
          sibling.matches(primary as string),
        ),
      ),
    [DANGER_BUTTONS, PRIMARY_BUTTONS],
  );
}

async function linkTops(links: Locator): Promise<number[]> {
  const boxes = await links.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
  return boxes;
}

type SettingsPage = (typeof MOCK_SETTINGS_PAGES)[number];

async function expectRoundTrips(
  page: Page,
  from: SettingsPage,
  others: SettingsPage[],
): Promise<void> {
  await settingsLink(page, from.label).click();
  await expect(settingsLink(page, from.label)).toHaveAttribute('aria-current', 'page');
  for (const to of others) {
    await expect(settingsLink(page, to.label)).toBeVisible();
    await settingsLink(page, to.label).click();
    await expect(page).toHaveURL(new RegExp(`${to.path}$`));
    await expect(settingsLink(page, to.label)).toHaveAttribute('aria-current', 'page');
    await settingsLink(page, from.label).click();
    await expect(page).toHaveURL(new RegExp(`${from.path}$`));
    await expect(settingsLink(page, from.label)).toHaveAttribute('aria-current', 'page');
  }
}

test.describe('S1 + S2 + S4 desktop settings pages', () => {
  test('headings step down, sidebar reaches every page, and danger stays apart from primary', async ({
    page,
  }) => {
    test.slow();
    await signIn(page);
    await visit(page, MOCK_SETTINGS_PAGES[0]!.path);
    for (const target of MOCK_SETTINGS_PAGES) {
      await expect(settingsLink(page, target.label)).toBeVisible();
      await settingsLink(page, target.label).click();
      await expect(page).toHaveURL(new RegExp(`${target.path}$`));
      await expect(settingsLink(page, target.label)).toHaveAttribute('aria-current', 'page');
      for (const other of MOCK_SETTINGS_PAGES) {
        await expect(settingsLink(page, other.label)).toBeVisible();
      }
      const tabs = page.getByRole('tab');
      const count = await tabs.count();
      for (let index = 0; index < Math.max(count, 1); index += 1) {
        if (count > 0) await tabs.nth(index).click();
        await openDetails(page);
        await expectHeadingOrder(page);
        expect(await rowsMixDangerAndPrimary(page)).toBe(false);
      }
    }
    for (const [index, from] of MOCK_SETTINGS_PAGES.entries()) {
      await expectRoundTrips(page, from, MOCK_SETTINGS_PAGES.slice(index + 1));
    }
  });
});

test.describe('S3 account menu', () => {
  test('has exactly Settings, Review and Sign out under the username', async ({ page }) => {
    const errors = collectPageErrors(page);
    await signIn(page);
    await page.getByRole('button', { name: MENU_TRIGGER }).click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText(MENU_ITEMS);
    expect(errors).toEqual([]);
  });
});

test.describe('S5 phone layout', () => {
  test.use({ viewport: PHONE });
  test('every page keeps sidebar links on one row with no horizontal scroll', async ({ page }) => {
    test.slow();
    await signIn(page);
    await visit(page, MOCK_SETTINGS_PAGES[0]!.path);
    for (const target of MOCK_SETTINGS_PAGES) {
      await settingsLink(page, target.label).click();
      await expect(page).toHaveURL(new RegExp(`${target.path}$`));
      const tops = await linkTops(settingsNav(page).getByRole('link'));
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(PIXEL_SLACK);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    }
  });
});

async function expectRowShown(page: Page, pageId: string, row: string): Promise<void> {
  const target = MOCK_SETTINGS_PAGES.find((candidate) => candidate.id === pageId);
  if (!target) throw new Error(`no settings page ${pageId}`);
  await expect(page).toHaveURL(new RegExp(`${target.path}#${row}$`));
  await expect(settingsLink(page, target.label)).toHaveAttribute('aria-current', 'page');
  const element = page.locator(`#${row}`);
  await expect(element).toBeVisible();
  await expect(element).toBeInViewport();
  await expect(element).toHaveAttribute('data-highlighted', '');
}

function providerWithBothCredentials(provider: string): Record<string, unknown> {
  return {
    provider,
    connected: true,
    authKind: 'api_key',
    keyHint: 'k9x2',
    status: 'active',
    connectedAt: new Date(0).toISOString(),
    subscriptionAvailable: true,
    hasApiKey: true,
    hasSubscription: true,
    authMode: 'api_key',
  };
}

async function provideRowsWithConditions(page: Page, request: APIRequestContext): Promise<void> {
  await configureWebSearch(request, { available: true });
  const knowledge = await request.post(`${MOCK_URL}/__mock/knowledge`, { data: { on: true } });
  expect(knowledge.ok()).toBe(true);
  await page.route('**/v1/model-providers', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    const providers = ['anthropic', 'openai'].map(providerWithBothCredentials);
    return route.fulfill({ response, json: { ...body, providers } });
  });
}

test.describe('S6 row deep links', () => {
  resetWebSearchMock();
  test.beforeEach(async ({ page, request }) => provideRowsWithConditions(page, request));
  test('/settings#<row> opens each target page at the row', async ({ page }) => {
    test.slow();
    await signIn(page);
    for (const [row, pageId] of Object.entries(SETTINGS_ROWS)) {
      await visit(page, `/settings#${row}`);
      await expectRowShown(page, pageId, row);
    }
  });
  test('/settings/<page>#<row> opens each row directly', async ({ page }) => {
    test.slow();
    await signIn(page);
    for (const [row, pageId] of Object.entries(SETTINGS_ROWS)) {
      await visit(page, `/settings/${pageId}#${row}`);
      await expectRowShown(page, pageId, row);
    }
  });
});
