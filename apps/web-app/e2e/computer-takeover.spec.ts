import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { AGENT_A_ID } from './mock/ids';
import { toolCallEvents, type TaskStreamEvent } from './mock/thread';
import {
  collectPageErrors,
  expectNoSeriousViolations,
  signInWithStream,
  type PushEvent,
} from './support/a11y';
import { open, start } from './support/pending';
import { MOCK_URL } from './support/visual';

const PANEL_NAME = '@triage-bot details';
const STREAM = /\/v1\/computer\/stream/;
const BANNER = '[data-testid="control-banner"]';
const WARNING_SECONDS = 30;
const MS_PER_SECOND = 1000;
const PAUSE_TASK = 'task-paused';
const COMPUTER_TOOL = 'computer@1:click';
const TAKEN_AT = '2026-03-04T09:42:00.000Z';
const PAUSED_LINE = 'Computer action — paused, you have control';
const PAUSED_TEXT =
  /^Paused while you control the desktop \(since .+\)\. Hand back control to continue\.$/;

interface Posts {
  state: string;
  lockVersion: number;
  controlPosts: { action: string; lock_version: number }[];
}

async function configure(request: APIRequestContext, data: Record<string, unknown>): Promise<void> {
  expect((await request.post(`${MOCK_URL}/__mock/computer`, { data })).ok()).toBe(true);
}

async function mock(request: APIRequestContext): Promise<Posts> {
  return (await (await request.get(`${MOCK_URL}/__mock/computer`)).json()) as Posts;
}

/** Opens the Computer tab and, when asked, starts watching so the live view is up. */
async function openComputer(
  page: Page,
  watch = true,
): Promise<{ push: PushEvent; computer: Locator }> {
  await page.routeWebSocket(STREAM, () => undefined);
  const push = await signInWithStream(page);
  await page.locator('.chat-header-toggle').click();
  const panel = page
    .getByRole('complementary', { name: PANEL_NAME })
    .or(page.getByRole('dialog', { name: PANEL_NAME }));
  await panel.getByRole('tab', { name: 'Computer' }).click();
  const computer = panel.getByRole('region', { name: 'Computer', exact: true });
  if (watch) {
    await computer.getByRole('button', { name: 'Watch live' }).click();
    await expect(computer.getByTestId('rfb-canvas')).toBeVisible();
  }
  return { push, computer };
}

/** Runs axe once the banner's entrance has finished, so colors are not sampled mid-fade. */
async function expectAccessible(page: Page, selector: string): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
  await expectNoSeriousViolations(page, selector);
}

/** Pushes a computer.control_changed event for the fixture agent. */
function control(push: PushEvent, payload: Record<string, unknown>, occurredAt?: string): void {
  push({
    id: `evt-${String(Math.random())}`,
    type: 'computer.control_changed',
    payload: { agent_id: AGENT_A_ID, ...payload },
    ...(occurredAt ? { occurred_at: occurredAt } : {}),
  });
}

/** A desktop tool call of the paused task, refused because the user holds control. */
function heldCall(): TaskStreamEvent[] {
  return toolCallEvents(PAUSE_TASK, 1, 'blocked', 'not_run:control_held').map((event) => ({
    ...event,
    payload: { ...event.payload, toolRef: COMPUTER_TOOL, action: 'click' },
  }));
}

test.beforeEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
  await configure(request, { state: 'agent' });
});
test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test('takes over and hands back, with input following the lock', async ({ page, request }) => {
  const errors = collectPageErrors(page);
  const { computer } = await openComputer(page);
  const canvas = computer.getByTestId('rfb-canvas');
  await expect(canvas).toHaveAttribute('data-view-only', 'true');
  await expect(computer.locator(BANNER)).toHaveCount(0);

  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
  await expect(canvas).toHaveAttribute('data-view-only', 'false');
  await expect(computer.getByRole('application')).toBeVisible();
  await expectAccessible(page, '[data-testid="computer-section"]');

  await computer.getByRole('button', { name: 'Hand back' }).click();
  await expect(computer.locator(BANNER)).toHaveCount(0);
  await expect(canvas).toHaveAttribute('data-view-only', 'true');
  await expect(computer.getByRole('button', { name: 'Take over' })).toBeFocused();
  expect((await mock(request)).controlPosts.map((post) => post.action)).toEqual([
    'take_over',
    'hand_back',
  ]);
  expect(errors).toEqual([]);
});

test('Shift+F12 leaves the remote keyboard for Hand back', async ({ page }) => {
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.getByRole('application')).toBeVisible();
  await computer.getByTestId('rfb-canvas').focus();
  await page.keyboard.press('Shift+F12');
  await expect(computer.getByRole('button', { name: 'Hand back' })).toBeFocused();
});

test('answers a request from the agent with Take over in the banner', async ({ page, request }) => {
  await configure(request, { controlRequested: true });
  const { computer } = await openComputer(page);
  await expect(computer.locator(BANNER)).toContainText('needs you to take over');
  await expectAccessible(page, '[data-testid="computer-section"]');
  await computer.locator(BANNER).getByRole('button', { name: 'Take over' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
});

test('shows control held in another tab and takes it here', async ({ page, request }) => {
  const { computer, push } = await openComputer(page);
  await configure(request, { state: 'user', lockVersion: 2 });
  control(push, {
    to: 'user',
    version: 2,
    expires_at: Math.floor(Date.now() / MS_PER_SECOND) + 300,
  });
  await expect(computer.locator(BANNER)).toContainText("You're in control in another tab.");
  await expect(computer.getByTestId('rfb-canvas')).toHaveAttribute('data-view-only', 'true');
  await expectAccessible(page, '[data-testid="computer-section"]');
  await computer.getByRole('button', { name: 'Control here' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
  await expect(computer.getByTestId('rfb-canvas')).toHaveAttribute('data-view-only', 'false');
});

test('warns before the idle timeout and Stay keeps control', async ({ page }) => {
  const { computer, push } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
  const until = Math.floor(Date.now() / MS_PER_SECOND) + WARNING_SECONDS;
  control(push, { to: 'user', version: 2, expires_at: until, reason: 'idle_warning' });
  await expect(computer.locator(BANNER)).toContainText('Handing back to @triage-bot in');
  await expectAccessible(page, '[data-testid="computer-section"]');
  await computer.getByRole('button', { name: 'Stay in control' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
});

test('says so when control returned to the agent by itself', async ({ page }) => {
  const { computer, push } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.locator(BANNER)).toContainText("You're in control.");
  control(push, { to: 'agent', version: 3, expires_at: 0, reason: 'idle_timeout' });
  await expect(computer.locator(BANNER)).toHaveCount(0);
  await expect(computer.getByText('Control returned to @triage-bot after 5 minutes')).toBeVisible();
  await expect(computer.getByTestId('rfb-canvas')).toHaveAttribute('data-view-only', 'true');
});

test('explains a conflict with another tab and a refused take over', async ({ page, request }) => {
  const { computer } = await openComputer(page);
  await configure(request, { nextControlConflict: true });
  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.getByText('Control changed in another tab.')).toBeVisible();
  await expect(computer.locator(BANNER)).toContainText("You're in control in another tab.");
  await configure(request, { state: 'agent', lockVersion: 9, controlFailure: 500 });
  await computer.getByRole('button', { name: 'Hand back' }).click();
  await expect(computer.locator(BANNER)).toContainText("Couldn't hand back");
});

test('hands back before the view disconnects when the tab is left', async ({ page, request }) => {
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  await expect(computer.getByRole('application')).toBeVisible();
  await page
    .getByRole('dialog', { name: 'Computer view' })
    .getByRole('button', { name: 'Close' })
    .click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect
    .poll(async () => (await mock(request)).controlPosts.map((post) => post.action))
    .toEqual(['take_over', 'hand_back']);
  expect((await mock(request)).state).toBe('agent');
});

test('pauses the running desktop tool while the user holds control', async ({ page }) => {
  const errors = collectPageErrors(page);
  const app = await open(page);
  await start(page, app);
  const created = { threadId: app.threadId(), taskId: PAUSE_TASK, ownerAgentId: AGENT_A_ID };
  app.push({ id: 'created-paused', type: 'task.created', payload: created });
  const [started, outcome] = heldCall();
  app.push(started);
  const tools = page.locator('.turn-streaming .tool-progress-item');
  await expect(tools).toHaveText(['Computer action — running']);
  control(app.push, { to: 'user', version: 2, expires_at: 0 }, TAKEN_AT);
  app.push(outcome);
  await expect(tools).toHaveText([PAUSED_LINE]);
  const text = page.locator('.turn-streaming .pending-text');
  await expect(text).toHaveText(PAUSED_TEXT);
  await expect(page.locator('.thread').getByText(/failed/i)).toHaveCount(0);
  await expectNoSeriousViolations(page, '.thread');
  control(app.push, { to: 'agent', version: 3, expires_at: 0 });
  await expect(page.getByText(PAUSED_LINE)).toHaveCount(0);
  await expect(page.getByText(PAUSED_TEXT)).toHaveCount(0);
  await expect(page.locator('.turn-streaming')).toBeVisible();
  await expect(page.getByRole('img', { name: '@triage-bot is thinking…' })).toBeVisible();
  expect(errors).toEqual([]);
});

/** Expects the viewer to cover the window, with the live frame below the head and banner. */
async function expectFullWindow(page: Page, dialog: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  const viewport = page.viewportSize() as { width: number; height: number };
  const box = await dialog.boundingBox();
  expect(box).toMatchObject({ x: 0, y: 0, width: viewport.width, height: viewport.height });
  const frame = await dialog.locator('.computer-frame').boundingBox();
  const head = await dialog.locator('.computer-viewer-head').boundingBox();
  expect(frame?.width).toBeGreaterThan(viewport.width * 0.9);
  expect(head?.y).toBeLessThan(frame?.y ?? 0);
}

test('Expand while only watching opens the viewer at full window size', async ({ page }) => {
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Expand' }).click();
  const dialog = page.getByRole('dialog', { name: 'Computer view' });
  await expectFullWindow(page, dialog);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Expand' })).toBeFocused();
});

test('take over fills the window and Hand back leaves it', async ({ page }) => {
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  const dialog = page.getByRole('dialog', { name: 'Computer view' });
  await expectFullWindow(page, dialog);
  const frame = await dialog.locator('.computer-frame').boundingBox();
  const banner = await dialog.locator(BANNER).boundingBox();
  expect(frame?.y).toBeGreaterThanOrEqual((banner?.y ?? 0) + (banner?.height ?? 0));
  const handBack = dialog.getByRole('button', { name: 'Hand back' });
  await expect(handBack).toBeInViewport();
  await handBack.click();
  await expect(dialog).toHaveCount(0);
  await expect(computer.getByRole('button', { name: 'Take over' })).toBeFocused();
});

test('keeps the banner in the expanded view and Escape stays with the desktop', async ({
  page,
}) => {
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  const dialog = page.getByRole('dialog', { name: 'Computer view' });
  await expect(dialog.locator(BANNER)).toContainText("You're in control.");
  await expectAccessible(page, '.computer-viewer');
  await dialog.getByTestId('rfb-canvas').focus();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
});

test('shows the banner without motion under reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { computer } = await openComputer(page);
  await computer.getByRole('button', { name: 'Take over' }).click();
  const banner = computer.locator(BANNER);
  await expect(banner).toBeVisible();
  const style = await banner.evaluate((node) => {
    const { animationName, transform } = getComputedStyle(node);
    return { animationName, transform };
  });
  // No slide: either no animation at all, or only the opacity fade.
  expect(['none', 'control-banner-fade']).toContain(style.animationName);
  expect(style.transform).toBe('none');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('fits the banner and hints at the keyboard', async ({ page }) => {
    const { computer } = await openComputer(page);
    await expect(computer.getByText('Works best with a keyboard.')).toBeVisible();
    await computer.getByRole('button', { name: 'Take over' }).click();
    await expect(computer.locator(BANNER)).toBeVisible();
    const body = page.locator('.agent-panel-body');
    const overflow = await body.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
