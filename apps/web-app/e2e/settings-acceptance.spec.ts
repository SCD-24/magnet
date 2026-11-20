import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { SETTINGS_ROWS } from '../src/settingsLink';
import { SETTINGS_PAGES } from '../src/settings/settingsRoutes';
import { collectPageErrors, signIn } from './support/a11y';
import { settingsLink, settingsNav } from './support/settings';
import { configureWebSearch, resetWebSearchMock } from './support/webSearch';
import { MENU_TRIGGER, MOCK_URL } from './support/visual';

const PHONE = { width: 375, height: 812 };
/** Sub-pixel slack when comparing layout positions. */
const PIXEL_SLACK = 1;
const MENU_ITEMS = ['Settings', /^Review/, 'Sign out'];
const DANGER_BUTTONS = '.button-danger, .button-danger-text';
const PRIMARY_BUTTONS = '.button-primary';

/** Signs in, then opens one settings page by its address. */
async function open(page: Page, path: string): Promise<void> {
  await signIn(page);
  await page.goto(path);
  await expect(settingsNav(page)).toBeVisible();
}

/** Opens every <details> on the page. */
async function openDetails(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll('details').forEach((details) => (details.open = true));
  });
}

/** Font sizes (px) of the visible headings of one level. */
function sizesOf(page: Page, level: string): Promise<number[]> {
  return page.evaluate((tag) => {
    const visible = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
    return [...document.querySelectorAll(tag)]
      .filter(visible)
      .map((el) => parseFloat(getComputedStyle(el).fontSize));
  }, level);
}

/** Asserts h1 > every h2 > every h3 among the headings showing now. */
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

test.describe('S1 heading sizes step down', () => {
  for (const { path, label } of SETTINGS_PAGES) {
    test(`${label}: h1 > h2 > h3, in every tab`, async ({ page }) => {
      await open(page, path);
      const tabs = page.getByRole('tab');
      const count = await tabs.count();
      for (let index = 0; index < Math.max(count, 1); index += 1) {
        if (count > 0) await tabs.nth(index).click();
        await openDetails(page);
        await expectHeadingOrder(page);
      }
    });
  }
});

test.describe('S2 sidebar reaches every page', () => {
  for (const from of SETTINGS_PAGES) {
    test(`from ${from.label} one click reaches every other page`, async ({ page }) => {
      await open(page, from.path);
      for (const to of SETTINGS_PAGES.filter((other) => other.id !== from.id)) {
        await expect(settingsLink(page, to.label)).toBeVisible();
        await settingsLink(page, to.label).click();
        await expect(page).toHaveURL(new RegExp(`${to.path}$`));
        await expect(settingsLink(page, to.label)).toHaveAttribute('aria-current', 'page');
        await settingsLink(page, from.label).click();
        await expect(settingsLink(page, from.label)).toHaveAttribute('aria-current', 'page');
      }
    });
  }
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

/** True when any parent row holds both a danger and a primary button. */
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

test.describe('S4 destructive buttons keep apart from primary ones', () => {
  for (const { path, label } of SETTINGS_PAGES) {
    test(`${label}: no row mixes danger and primary buttons`, async ({ page }) => {
      await open(page, path);
      const tabs = page.getByRole('tab');
      const count = await tabs.count();
      for (let index = 0; index < Math.max(count, 1); index += 1) {
        if (count > 0) await tabs.nth(index).click();
        await openDetails(page);
        expect(await rowsMixDangerAndPrimary(page)).toBe(false);
      }
    });
  }
});

/** Top edges of the sidebar links. */
async function linkTops(links: Locator): Promise<number[]> {
  const boxes = await links.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
  return boxes;
}

test.describe('S5 phone layout', () => {
  test.use({ viewport: PHONE });
  for (const { path, label } of SETTINGS_PAGES) {
    test(`${label}: sidebar links on one row, no horizontal scroll`, async ({ page }) => {
      await open(page, path);
      const tops = await linkTops(settingsNav(page).getByRole('link'));
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(PIXEL_SLACK);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

/** Waits for the row to be on the right page, in view and highlighted. */
async function expectRowShown(page: Page, pageId: string, row: string): Promise<void> {
  const target = SETTINGS_PAGES.find((candidate) => candidate.id === pageId);
  if (!target) throw new Error(`no settings page ${pageId}`);
  await expect(page).toHaveURL(new RegExp(`${target.path}#${row}$`));
  await expect(settingsLink(page, target.label)).toHaveAttribute('aria-current', 'page');
  const element = page.locator(`#${row}`);
  await expect(element).toBeVisible();
  await expect(element).toBeInViewport();
  await expect(element).toHaveAttribute('data-highlighted', '');
}

/** A provider connected with both a key and a subscription, so its auth-mode switch shows. */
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

/**
 * The mock lists no providers and no search provider by default, so the auth-mode switches and
 * the Web search row (which render only for such providers) would be absent. Gives both. The
 * knowledge feature is off by default too, so its Search and memory row is switched on here.
 */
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
  for (const [row, pageId] of Object.entries(SETTINGS_ROWS)) {
    test(`/settings#${row} opens ${pageId} at the row`, async ({ page }) => {
      await open(page, `/settings#${row}`);
      await expectRowShown(page, pageId, row);
    });
    test(`/settings/${pageId}#${row} opens the row`, async ({ page }) => {
      await open(page, `/settings/${pageId}#${row}`);
      await expectRowShown(page, pageId, row);
    });
  }
});
