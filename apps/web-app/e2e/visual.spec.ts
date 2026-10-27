import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { PushEvent } from './support/a11y';
import { AGENT_A_ID, FIXED_TIME } from './mock/ids';
import { RECIPIENT_ID, ROOT_TEXT, SENDER_ID, chainFixture, item } from './support/agent-messages';
import { PENDING_SCREENS } from './support/pending-screens';
import {
  AGENT_HANDLE,
  MOCK_URL,
  USERNAME,
  deliverHistory,
  expectRegion,
  expectScreen,
  isMobileProject,
  openApp,
  sendMessage,
  useFixedClock,
  type OpenOptions,
} from './support/visual';

const ROW_NAME = `@${AGENT_HANDLE}`;
const PANEL_NAME = `${ROW_NAME} details`;
/** Widest viewport where the rail lives in the header's drawer (MOBILE_MAX_WIDTH). */
const DRAWER_MAX_WIDTH = 639;
const LONG_HANDLE = 'quarterly-financial-reporting-and-reconciliation-assistant';
const COMPOSER_LINES = 12;
const FULL_THREAD_AGENT_TURNS = 2;
const ROOT_TEXT_PREFIX = 20;
const SEEDED_ROUTINES = 4;
const WARNING_SECONDS = 30;
const MS_PER_SECOND = 1000;
/** Unix seconds the idle warning counts down to; the page clock is frozen at FIXED_TIME. */
const FAR_FUTURE_SECONDS = Date.parse(FIXED_TIME) / MS_PER_SECOND + WARNING_SECONDS;

useFixedClock();

/** What a screen's show step works with. */
interface Ctx {
  page: Page;
  request: APIRequestContext;
  /** Delivers an event on the live stream. */
  push: PushEvent;
}

interface Screen {
  name: string;
  /** Mock state to seed before the app loads. */
  open?: OpenOptions;
  /** Not reachable on a phone-sized viewport (a long-press menu there needs the drawer). */
  desktopOnly?: boolean;
  /** Only exists on a phone-sized viewport. */
  mobileOnly?: boolean;
  /** Runs before the app loads, e.g. to stub a route. */
  before?: (page: Page) => Promise<void>;
  /** Drives the app into the state to capture. */
  show: (page: Page, ctx: Ctx) => Promise<void>;
  /** Captures this element instead of the viewport. */
  region?: (page: Page) => Locator;
  /** Leaves the pointer where `show` put it instead of parking it in the corner. */
  keepPointer?: boolean;
}

function isDrawerLayout(page: Page): boolean {
  return (page.viewportSize()?.width ?? Infinity) <= DRAWER_MAX_WIDTH;
}

async function openDrawer(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open agent list' }).click();
  await expect(page.getByRole('dialog', { name: 'Agents' })).toBeVisible();
}

async function openAccountMenu(page: Page): Promise<void> {
  if (isDrawerLayout(page)) await openDrawer(page);
  await page.getByRole('button', { name: `Account menu for ${USERNAME}` }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
}

async function openPanel(page: Page): Promise<void> {
  await page.locator('.chat-header-toggle').click();
  const panel = page.getByRole('complementary', { name: PANEL_NAME });
  await expect(panel.or(page.getByRole('dialog', { name: PANEL_NAME }))).toBeVisible();
}

async function showMain(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: `@${AGENT_HANDLE} is ready` })).toBeVisible();
}

async function showThread(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Needs your approval' })).toBeVisible();
}

async function showAppearance(page: Page): Promise<void> {
  await openSettings(page);
  await page.getByRole('tab', { name: 'Appearance', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Appearance' })).toBeVisible();
}

function routinesSection(page: Page): Locator {
  return page.getByRole('region', { name: 'Routines', exact: true });
}

async function showRoutines(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByRole('tab', { name: 'Routines' }).click();
  await expect(routinesSection(page).getByRole('listitem')).toHaveCount(SEEDED_ROUTINES);
}

async function showRoutinesEmpty(page: Page, { request }: Ctx): Promise<void> {
  const seeded = await request.post(`${MOCK_URL}/__mock/routines`, {
    data: { routines: 'empty' },
  });
  expect(seeded.ok()).toBe(true);
  await openPanel(page);
  await page.getByRole('tab', { name: 'Routines' }).click();
  await expect(routinesSection(page).getByText('No routines yet.')).toBeVisible();
}

async function showPanelTabs(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByRole('tab', { name: 'Routines' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Routines' })).toBeVisible();
}

async function openComputerTab(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByRole('tab', { name: 'Computer' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Computer' })).toBeVisible();
}

async function showComputerAsleep(page: Page): Promise<void> {
  await openComputerTab(page);
  await expect(page.locator('.computer-status')).toHaveText('Asleep');
  await expect(page.getByRole('button', { name: 'Wake and watch' })).toBeVisible();
}

function computerSection(page: Page): Locator {
  return page.getByTestId('computer-section');
}

/** The Computer tab with "Its own computer" chosen and unsaved, so Save and Cancel show. */
async function showComputerPlacement(page: Page): Promise<void> {
  await openComputerTab(page);
  const section = computerSection(page);
  await section.getByRole('radio', { name: 'Its own computer' }).check();
  await expect(section.getByRole('checkbox', { name: 'Can use Shared files' })).toBeVisible();
  await expect(section.getByRole('button', { name: 'Save' })).toBeVisible();
  await expect(section.getByRole('button', { name: 'Cancel' })).toBeVisible();
}

async function stubComputerStream(page: Page): Promise<void> {
  await page.routeWebSocket(/\/v1\/computer\/stream/, () => undefined);
}

async function showComputerLive(page: Page, { request }: Ctx): Promise<void> {
  await request.post(`${MOCK_URL}/__mock/computer`, { data: { state: 'agent' } });
  await openComputerTab(page);
  await page.getByRole('button', { name: 'Watch live' }).click();
  await expect(page.getByTestId('rfb-canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop watching' })).toBeVisible();
}

async function watchComputer(page: Page, { request }: Ctx, data: Record<string, unknown>) {
  await request.post(`${MOCK_URL}/__mock/computer`, { data: { state: 'agent', ...data } });
  await openComputerTab(page);
  await page.getByRole('button', { name: 'Watch live' }).click();
  await expect(page.getByTestId('rfb-canvas')).toBeVisible();
}

async function settleBanner(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByTestId('control-banner')).toContainText(text);
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
}

function controlEvent(push: PushEvent, payload: Record<string, unknown>): void {
  push({
    id: `evt-${String(payload.version)}`,
    type: 'computer.control_changed',
    payload: { agent_id: AGENT_A_ID, ...payload },
  });
}

async function showControlDriving(page: Page, ctx: Ctx): Promise<void> {
  await watchComputer(page, ctx, {});
  await page.getByRole('button', { name: 'Take over' }).click();
  await settleBanner(page, "You're in control.");
}

async function showControlRequested(page: Page, ctx: Ctx): Promise<void> {
  await watchComputer(page, ctx, { controlRequested: true });
  await settleBanner(page, 'needs you to take over');
}

async function showControlElsewhere(page: Page, ctx: Ctx): Promise<void> {
  await watchComputer(page, ctx, {});
  await ctx.request.post(`${MOCK_URL}/__mock/computer`, {
    data: { state: 'user', lockVersion: 2 },
  });
  controlEvent(ctx.push, { to: 'user', version: 2, expires_at: FAR_FUTURE_SECONDS });
  await settleBanner(page, 'in another tab');
}

async function showControlWarning(page: Page, ctx: Ctx): Promise<void> {
  await showControlDriving(page, ctx);
  controlEvent(ctx.push, {
    to: 'user',
    version: 2,
    expires_at: FAR_FUTURE_SECONDS,
    reason: 'idle_warning',
  });
  await settleBanner(page, 'Handing back to');
}

async function showModelPicker(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByRole('combobox', { name: 'Model' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
}

async function showDrawer(page: Page): Promise<void> {
  await openDrawer(page);
  await expect(
    page.getByRole('dialog', { name: 'Agents' }).getByRole('button', { name: ROW_NAME }),
  ).toBeVisible();
}

async function showContextMenu(page: Page): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Agents' });
  await nav.getByRole('button', { name: ROW_NAME }).click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
}

async function showBadgeHover(page: Page): Promise<void> {
  await showMain(page);
  await page.locator('.chat-header-model').hover();
}

async function stubLongHandle(page: Page): Promise<void> {
  await page.route('**/v1/agents*', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { agents: { handle: string }[] };
    const agents = body.agents.map((agent) => ({ ...agent, handle: LONG_HANDLE }));
    await route.fulfill({ response, json: { ...body, agents } });
  });
}

async function showLongName(page: Page): Promise<void> {
  await expect(page.locator('.chat-header-name')).toContainText(LONG_HANDLE);
}

async function showFullThread(page: Page, { request, push }: Ctx): Promise<void> {
  const threadId = await sendMessage(page, 'Run the checks and email ops when they pass.');
  await deliverHistory(request, push, threadId);
  await expect(page.locator('.agent-message-card')).toHaveCount(1);
  await expect(page.locator('.turn-agent:not(.turn-streaming)')).toHaveCount(
    FULL_THREAD_AGENT_TURNS,
  );
  await showThread(page);
}

async function showStreaming(page: Page, { push }: Ctx): Promise<void> {
  const threadId = await sendMessage(page, 'Summarise this week.');
  push({ id: 'stream-task', type: 'task.created', payload: { threadId, taskId: 'task-stream' } });
  await expect(page.locator('.turn-streaming')).toBeVisible();
}

async function showThreadError(page: Page, { push }: Ctx): Promise<void> {
  const threadId = await sendMessage(page, 'Email the weekly status to ops.');
  const taskId = 'task-error';
  push({ id: 'error-created', type: 'task.created', payload: { threadId, taskId } });
  push({
    id: 'error-failed',
    type: 'task.failed',
    payload: { threadId, taskId, error: 'The email tool could not reach the mail server.' },
  });
  await expect(page.locator('.turn-failure')).toBeVisible();
}

function composer(page: Page): Locator {
  return page.locator('form.composer');
}

async function showComposerEmpty(page: Page): Promise<void> {
  await showMain(page);
  await page.getByRole('textbox', { name: 'Message' }).blur();
  await expect(page.getByRole('textbox', { name: 'Message' })).not.toBeFocused();
}

async function showComposerText(page: Page): Promise<void> {
  await showMain(page);
  await page.getByRole('textbox', { name: 'Message' }).fill('Draft the weekly status email.');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
}

async function showComposerMaxLines(page: Page): Promise<void> {
  await showMain(page);
  const lines = Array.from({ length: COMPOSER_LINES }, (_, i) => `Line ${String(i + 1)}`);
  await page.getByRole('textbox', { name: 'Message' }).fill(lines.join('\n'));
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
}

/** Sends a message and delivers a delegation to the second agent as the live stream would. */
async function deliverDelegation(page: Page, push: PushEvent): Promise<void> {
  const threadId = await sendMessage(page, 'Check the checkout test.');
  const [root] = chainFixture();
  if (root) {
    // The open agent is the recipient; the sender's task ran in its own, different thread.
    const shown = item(threadId, { ...root, from: RECIPIENT_ID, to: SENDER_ID });
    push({
      ...shown,
      sender_thread_id: 'e2e-sender-thread',
    } as unknown as Parameters<PushEvent>[0]);
  }
  await expect(page.locator('.agent-message-card')).toHaveCount(1);
  await expect(page.locator('.agent-message-card')).toContainText(
    ROOT_TEXT.slice(0, ROOT_TEXT_PREFIX),
  );
}

async function showAgentMessage(page: Page, { push }: Ctx): Promise<void> {
  await deliverDelegation(page, push);
}

async function showAgentMessageExpanded(page: Page, { push }: Ctx): Promise<void> {
  await deliverDelegation(page, push);
  await page.locator('.agent-message-card').getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByRole('button', { name: 'Show less' })).toBeVisible();
}

/** The core screens, in the order of the visual spec's acceptance list. */
const SCREENS: Screen[] = [
  { name: 'main', show: showMain },
  { name: 'thread', open: { thread: true }, show: showThread },
  { name: 'account-menu', show: openAccountMenu },
  { name: 'settings', show: openSettings },
  { name: 'settings-appearance', show: showAppearance },
  { name: 'agent-panel', show: openPanel },
  { name: 'agent-panel-tabs', show: showPanelTabs },
  { name: 'computer-asleep', show: showComputerAsleep },
  { name: 'computer-live', before: stubComputerStream, show: showComputerLive },
  { name: 'computer-control-driving', before: stubComputerStream, show: showControlDriving },
  { name: 'computer-control-requested', before: stubComputerStream, show: showControlRequested },
  { name: 'computer-control-elsewhere', before: stubComputerStream, show: showControlElsewhere },
  { name: 'computer-control-warning', before: stubComputerStream, show: showControlWarning },
  {
    name: 'computer-placement',
    before: stubComputerStream,
    region: computerSection,
    show: showComputerPlacement,
  },
  { name: 'model-picker', show: showModelPicker },
  { name: 'routines-list', region: routinesSection, show: showRoutines },
  { name: 'routines-empty', desktopOnly: true, region: routinesSection, show: showRoutinesEmpty },
  { name: 'routines-mobile', mobileOnly: true, region: routinesSection, show: showRoutines },
  { name: 'context-menu', desktopOnly: true, show: showContextMenu },
  { name: 'drawer-open', mobileOnly: true, show: showDrawer },
  { name: 'header-badge-hover', desktopOnly: true, keepPointer: true, show: showBadgeHover },
  { name: 'header-long-name', before: stubLongHandle, show: showLongName },
  { name: 'thread-full', open: { thread: 'full', agents: 'two' }, show: showFullThread },
  { name: 'thread-streaming', show: showStreaming },
  { name: 'thread-error', show: showThreadError },
  ...PENDING_SCREENS,
  { name: 'composer-empty', region: composer, show: showComposerEmpty },
  { name: 'composer-focused-text', region: composer, show: showComposerText },
  { name: 'composer-max-lines', region: composer, show: showComposerMaxLines },
  { name: 'thread-agent-message', open: { agents: 'two' }, show: showAgentMessage },
  {
    name: 'thread-agent-message-expanded',
    open: { agents: 'two' },
    show: showAgentMessageExpanded,
  },
];

test.describe('visual snapshots', () => {
  for (const screen of SCREENS) {
    test(screen.name, async ({ page, request }, testInfo) => {
      const mobile = isMobileProject(testInfo.project.name);
      test.skip(Boolean(screen.desktopOnly) && mobile);
      test.skip(Boolean(screen.mobileOnly) && !mobile);
      await screen.before?.(page);
      const push = await openApp(page, request, screen.open);
      await screen.show(page, { page, request, push });
      if (screen.region) await expectRegion(page, screen.region(page), screen.name);
      else await expectScreen(page, screen.name, { keepPointer: screen.keepPointer });
    });
  }
});
