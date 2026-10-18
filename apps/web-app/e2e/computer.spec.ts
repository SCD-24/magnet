import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations, signIn } from './support/a11y';

const MOCK_URL = `http://localhost:${process.env.E2E_MOCK_PORT ?? '4010'}`;
const PANEL_NAME = '@triage-bot details';
const STREAM = /\/v1\/computer\/stream/;
const VM_SLEEPING = 4409;
const NARROW = { width: 390, height: 844 };

interface Counters {
  state: string;
  statusReads: number;
  tickets: number;
}

/** What the page's stubbed stream socket saw. */
interface StreamLog {
  urls: string[];
  closed: number;
}

async function configure(request: APIRequestContext, data: Record<string, unknown>): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/computer`, { data })).ok()).toBe(true);
}

async function counters(request: APIRequestContext): Promise<Counters> {
  return (await (await request.get(`${MOCK_URL}/__mock/computer`)).json()) as Counters;
}

/** Accepts stream sockets, recording them; `closeWith` makes the next one end with that code. */
async function stubStream(page: Page, closeWith?: number): Promise<StreamLog> {
  const log: StreamLog = { urls: [], closed: 0 };
  await page.routeWebSocket(STREAM, (route) => {
    log.urls.push(route.url());
    void route.onClose(() => (log.closed += 1));
    if (closeWith !== undefined) route.close({ code: closeWith });
  });
  return log;
}

async function openComputer(page: Page) {
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page
    .getByRole('complementary', { name: PANEL_NAME })
    .or(page.getByRole('dialog', { name: PANEL_NAME }));
  await panel.getByRole('tab', { name: 'Computer' }).click();
  return panel.getByRole('region', { name: 'Computer', exact: true });
}

/**
 * Waits until every finite animation in the region has finished, so axe reads the final colours
 * and not the blend of a banner that is still fading in. Endless animations (the warning pulse)
 * are left running.
 */
async function settleAnimations(page: Page, selector: string): Promise<void> {
  await page
    .locator(selector)
    .first()
    .evaluate(async (region) => {
      const running = region
        .getAnimations({ subtree: true })
        .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime));
      await Promise.all(running.map((animation) => animation.finished.catch(() => undefined)));
    });
}

/** Scans the region for serious violations once its entrance animations have finished. */
async function expectSettledNoSeriousViolations(page: Page, selector: string): Promise<void> {
  await settleAnimations(page, selector);
  await expectNoSeriousViolations(page, selector);
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('shows the status of an asleep computer without waking it', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  const computer = await openComputer(page);
  await expect(computer.locator('.computer-status')).toHaveText('Asleep');
  await expect(computer.getByRole('button', { name: 'Wake and watch' })).toBeVisible();
  await expect.poll(async () => (await counters(request)).statusReads).toBeGreaterThan(0);
  expect((await counters(request)).tickets).toBe(0);
  await expectSettledNoSeriousViolations(page, '[data-testid="computer-section"]');
  expect(errors).toEqual([]);
});

test("says agent computers aren't available yet when the deployment has no VM driver", async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  await configure(request, { vmsAvailable: false });
  const computer = await openComputer(page);
  await expect(computer).toContainText("Agent computers aren't available on this deployment yet.");
  const link = computer.getByRole('link', { name: 'Learn more in the docs' });
  await expect(link).toHaveAttribute('href', /docs\/architecture\/agent-computer\.md$/);
  await expect(computer.getByRole('button', { name: 'Wake and watch' })).toHaveCount(0);
  await expect(computer.locator('.computer-status')).toHaveCount(0);
  expect((await counters(request)).tickets).toBe(0);
  await expectSettledNoSeriousViolations(page, '[data-testid="computer-section"]');
  expect(errors).toEqual([]);
});

test('does not read the status until the Computer tab is open', async ({ page, request }) => {
  await signIn(page);
  await page.locator('.chat-header-toggle').click();
  await expect(page.getByRole('tab', { name: 'Computer' })).toBeVisible();
  expect((await counters(request)).statusReads).toBe(0);
});

test('wakes the computer and watches it live, view only', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  const log = await stubStream(page);
  const computer = await openComputer(page);
  await computer.getByRole('button', { name: 'Wake and watch' }).click();
  await expect(computer.locator('.computer-status')).toHaveText(/Waking up/);
  await expect(computer.getByTestId('rfb-canvas')).toBeVisible();
  await expect(computer.locator('.computer-status')).toHaveText('Agent is working');
  await expect(computer.getByRole('img', { name: /view only/ })).toBeVisible();
  expect(log.urls).toHaveLength(1);
  expect(log.urls[0]).toMatch(/\?ticket=ticket-1&agent=/);
  expect((await counters(request)).tickets).toBe(1);
  await computer.getByRole('button', { name: 'Stop watching' }).click();
  await expect.poll(() => log.closed).toBeGreaterThan(0);
  await expect(computer.getByTestId('rfb-canvas')).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Watch live' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('expands the live view into a dialog and returns focus on Escape', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  await configure(request, { state: 'user' });
  await stubStream(page);
  const computer = await openComputer(page);
  await expect(computer.locator('.computer-status')).toHaveText("You're in control in another tab");
  await computer.getByRole('button', { name: 'Watch live' }).click();
  await expect(computer.getByTestId('rfb-canvas')).toBeVisible();
  await computer.getByRole('button', { name: 'Expand' }).click();
  const dialog = page.getByRole('dialog', { name: 'Computer view' });
  await expect(dialog.getByTestId('rfb-canvas')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await expectSettledNoSeriousViolations(page, '.computer-viewer');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(computer.getByTestId('rfb-canvas')).toBeVisible();
  await expect(computer.getByRole('button', { name: 'Expand' })).toBeFocused();
  expect(errors).toEqual([]);
});

test('disconnects when the user leaves the Computer tab', async ({ page, request }) => {
  await configure(request, { state: 'agent' });
  const log = await stubStream(page);
  const computer = await openComputer(page);
  await computer.getByRole('button', { name: 'Watch live' }).click();
  await expect(computer.getByTestId('rfb-canvas')).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect.poll(() => log.closed).toBeGreaterThan(0);
});

test('says so when the computer went to sleep (close 4409)', async ({ page, request }) => {
  await configure(request, { state: 'agent' });
  await stubStream(page, VM_SLEEPING);
  const computer = await openComputer(page);
  await computer.getByRole('button', { name: 'Watch live' }).click();
  await expect(computer.getByRole('alert')).toHaveText('The computer went to sleep.');
  await expect(computer.getByRole('button', { name: 'Watch live' })).toBeVisible();
});

test('says so when the computer is not ready for a view', async ({ page, request }) => {
  await configure(request, { state: 'agent', ticketRefused: true });
  const computer = await openComputer(page);
  await computer.getByRole('button', { name: 'Watch live' }).click();
  await expect(computer.getByRole('alert')).toContainText('not ready');
});

test('shows a status error when the computer cannot be reached', async ({ page, request }) => {
  await configure(request, { statusFailure: 503 });
  const computer = await openComputer(page);
  await expect(computer.locator('.computer-status')).toHaveText(
    "Can't reach the computer right now",
  );
});

test.describe('on a phone', () => {
  test.use({ viewport: NARROW });

  test('fits the sheet and watches live without horizontal overflow', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await configure(request, { state: 'agent' });
    await stubStream(page);
    await signIn(page);
    await page.locator('.chat-header-toggle').click();
    const dialog = page.getByRole('dialog', { name: PANEL_NAME });
    await dialog.getByRole('tab', { name: 'Computer' }).click();
    await dialog.getByRole('button', { name: 'Watch live' }).click();
    await expect(dialog.getByTestId('rfb-canvas')).toBeVisible();
    const body = dialog.locator('.agent-panel-body');
    const overflow = await body.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
});
