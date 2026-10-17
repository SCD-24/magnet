import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/** Handle of the fixture agent served by the mock API (set-model.200.json). */
const AGENT_HANDLE = 'triage-bot';
const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const LAYOUT_TOLERANCE_PX = 1;
const LOAD_ERROR = 'Could not load your agents.';
const RAIL_LOADING = 'nav.rail[aria-busy=true]';

type Mode = 'fail-once' | 'fail' | 'delay';

/** Records uncaught page errors so the test can assert there were none. */
function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function fault(request: APIRequestContext, mode: Mode): Promise<void> {
  const response = await request.post(`${MOCK_URL}/__mock/fault`, {
    data: { target: 'agents', mode },
  });
  expect(response.ok()).toBe(true);
}

/** Opens the app with the live-stream WebSocket stubbed; does not wait for any state. */
async function open(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/stream/, () => undefined);
  await page.goto('/');
}

function agentButton(page: Page) {
  return page
    .getByRole('navigation', { name: 'Agents' })
    .getByRole('button', { name: new RegExp(AGENT_HANDLE) });
}

function retryButton(page: Page) {
  return page.getByRole('button', { name: 'Retry' });
}

type Box = { x: number; y: number; width: number; height: number } | null;

/** Asserts two bounding boxes match within the layout tolerance. */
function expectSameBox(before: Box, after: Box): void {
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const delta = Math.abs((after?.[key] ?? 0) - (before?.[key] ?? 0));
    expect(delta, key).toBeLessThanOrEqual(LAYOUT_TOLERANCE_PX);
  }
}

async function expectSkeletonSwap(page: Page): Promise<void> {
  await expect(page.locator(RAIL_LOADING)).toBeVisible();
  await expect(page.getByText('Loading agents…')).toBeAttached();
  const before = await page.locator('.chat-main').boundingBox();
  await expect(agentButton(page)).toBeVisible();
  await expect(page.locator(RAIL_LOADING)).toHaveCount(0);
  expectSameBox(before, await page.locator('.chat-main').boundingBox());
}

function loadingTests(): void {
  test('shows the skeleton shell, then swaps in the rail without layout shift', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await fault(request, 'delay');
    await open(page);
    await expectSkeletonSwap(page);
    expect(errors).toEqual([]);
  });

  test('does not animate skeletons under reduced motion', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fault(request, 'delay');
    await open(page);
    const skeleton = page.locator('.skeleton').first();
    await expect(skeleton).toBeVisible();
    const name = await skeleton.evaluate((node) => getComputedStyle(node).animationName);
    expect(name).toBe('none');
    expect(errors).toEqual([]);
  });
}

function errorTests(): void {
  test('shows an inline error and retries from the keyboard without reloading', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await fault(request, 'fail-once');
    await open(page);
    await expect(page.getByRole('alert')).toContainText(LOAD_ERROR);
    await expect(page.locator('.chat')).toBeVisible();
    const url = page.url();
    await page.evaluate(() => Object.assign(window, { __noReload: true }));
    await retryButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.chat-header-name')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => (window as { __noReload?: boolean }).__noReload)).toBe(true);
    expect(errors).toEqual([]);
  });
}

/** Asserts a box lies fully inside the mobile viewport. */
function expectWithinViewport(box: Box): void {
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(MOBILE_VIEWPORT.width);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(MOBILE_VIEWPORT.height);
}

function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
}

function mobileTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('keeps Retry reachable without horizontal scroll', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await fault(request, 'fail');
    await open(page);
    await expect(retryButton(page)).toBeVisible();
    expectWithinViewport(await retryButton(page).boundingBox());
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
}

function emptyTests(): void {
  test('prompt chips fill the composer without sending', async ({ page }) => {
    const errors = collectPageErrors(page);
    const posts: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().startsWith(MOCK_URL + '/v1/')) posts.push(req.url());
    });
    await open(page);
    await expect(page.getByRole('heading', { name: `@${AGENT_HANDLE} is ready` })).toBeVisible();
    const chip = page.locator('.prompt-chip').first();
    const text = (await chip.textContent()) ?? '';
    await chip.click();
    const area = page.getByRole('textbox', { name: 'Message' });
    await expect(area).toHaveValue(text);
    await expect(area).toBeFocused();
    expect(posts).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test.describe('chat loading, error and empty states', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });
  test.describe('loading', loadingTests);
  test.describe('error', errorTests);
  test.describe('mobile error', mobileTests);
  test.describe('empty', emptyTests);
});
