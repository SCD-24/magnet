import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import {
  RECIPIENT,
  RECIPIENT_ID,
  SENDER,
  SENDER_ID,
  openAgentMessageApp,
  type AgentMessageApp,
  type AgentMessageFixture,
} from './support/agent-messages';

const STATUS_TEXT = `Working for ${SENDER}`;
const TASK_ID = 'task-wf-1';
const SENDER_TASK_ID = 'task-sender-1';
const DESKTOP = { width: 1280, height: 800 };
const MOBILE_WIDTH = 390;
const TABLET_EDGE_WIDTH = 639;
const PHONE_WIDTHS = [MOBILE_WIDTH, TABLET_EDGE_WIDTH];
const PHONE_HEIGHT = 844;
const HEADER_HEIGHT = 56;

const MESSAGE: AgentMessageFixture = {
  id: 'wf-msg',
  correlation: 'wf-1',
  hop: 0,
  from: SENDER_ID,
  to: RECIPIENT_ID,
  text: 'Please take over the release checklist.',
};

const DROP_NOTES = [
  [
    'hop_limit',
    `Paused after 3 agent-to-agent replies so they don't loop. ${RECIPIENT} is waiting. Reply to continue.`,
  ],
  [
    'wake_limit',
    `Paused after 10 agent turns so they don't loop. ${RECIPIENT} is waiting. Reply to continue.`,
  ],
  ['fanout_limit', 'Stopped: this task sent too many messages'],
  ['rate_limit', 'Stopped: hourly agent message limit reached'],
] as const;

/** The rail row of the recipient agent, wherever the rail currently lives. */
const row = (page: Page): Locator => page.locator(`.rail-item[data-agent-id="${RECIPIENT_ID}"]`);

/** The status region of the chat header. */
const headerStatus = (page: Page): Locator =>
  page.getByRole('status').filter({ hasText: 'Working for' });

type Push = (type: string, payload: Record<string, unknown>, id: string) => void;

interface Opened {
  app: AgentMessageApp;
  push: Push;
}

async function open(page: Page, request: APIRequestContext): Promise<Opened> {
  const app = await openAgentMessageApp(page, request);
  const push: Push = (type, payload, id) =>
    app.push({ id, type, payload: { threadId: app.threadId, ...payload } });
  return { app, push };
}

function startWork({ app, push }: Opened): void {
  app.deliver([MESSAGE]);
  push(
    'task.created',
    { taskId: TASK_ID, ownerAgentId: RECIPIENT_ID, threadId: app.threadId },
    'ev-wf-created',
  );
}

async function expectRowStatus(page: Page): Promise<void> {
  await expect(row(page)).toContainText(STATUS_TEXT);
  await expect(row(page).locator('.working-dot')).toHaveAttribute('aria-hidden', 'true');
  await expect(row(page).locator('.model-badge')).toHaveCount(0);
  await expectNoSeriousViolations(page, '.rail');
}

async function expectHeaderStatus(page: Page): Promise<void> {
  await row(page).click();
  await expect(headerStatus(page)).toContainText(STATUS_TEXT);
  await expect(headerStatus(page).getByRole('button', { name: 'View message' })).toBeVisible();
  await expectNoSeriousViolations(page, '.chat-main');
}

type Fixtures = { page: Page; request: APIRequestContext };

async function lifecycleTest({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  const opened = await open(page, request);
  await expect(row(page)).not.toContainText('Working for');
  startWork(opened);
  await expectRowStatus(page);
  await expectHeaderStatus(page);
  opened.push('task.completed', { taskId: TASK_ID }, 'ev-wf-done');
  await expect(page.getByText(STATUS_TEXT)).toHaveCount(0);
  await expect(row(page).locator('.model-badge')).toHaveCount(1);
  expect(errors).toEqual([]);
}

async function failureTest({ page, request }: Fixtures): Promise<void> {
  const opened = await open(page, request);
  startWork(opened);
  await expect(row(page)).toContainText(STATUS_TEXT);
  opened.push('task.failed', { taskId: TASK_ID, error: 'boom' }, 'ev-wf-failed');
  await expect(page.getByText(STATUS_TEXT)).toHaveCount(0);
}

async function viewMessageTest({ page, request }: Fixtures): Promise<void> {
  const errors = collectPageErrors(page);
  const opened = await open(page, request);
  await page.route('**/v1/threads/*/events*', (route) =>
    route.fulfill({
      json: { events: opened.app.history([MESSAGE]), prevBefore: null, openTasks: [] },
    }),
  );
  startWork(opened);
  await row(page).click();
  await headerStatus(page).getByRole('button', { name: 'View message' }).click();
  const conversation = page.getByRole('region', { name: `Conversation with ${RECIPIENT}` });
  await expect(conversation).toBeVisible();
  await expect(page.locator(`#agent-message-${MESSAGE.id}`)).toBeFocused();
  expect(errors).toEqual([]);
}

function statusTests(): void {
  test.use({ viewport: DESKTOP });
  test('shows in the row and header with text and clears with the task, without a reload', ({
    page,
    request,
  }) => lifecycleTest({ page, request }));
  test('clears when the task fails', ({ page, request }) => failureTest({ page, request }));
  test("'View message' opens the message that started the work", ({ page, request }) =>
    viewMessageTest({ page, request }));
}

/** Real drop events carry no threadId, so they go straight to the app, not through `push`. */
function pushDrop({ app, push }: Opened, reason: string): void {
  push('task.created', { taskId: SENDER_TASK_ID, ownerAgentId: SENDER_ID }, `ev-sender-${reason}`);
  app.push({
    id: `ev-drop-${reason}`,
    type: 'agent.message.dropped',
    payload: {
      reason,
      senderAgentId: SENDER_ID,
      recipientAgentId: RECIPIENT_ID,
      senderTaskId: SENDER_TASK_ID,
    },
  });
}

function noteTests(): void {
  test.use({ viewport: DESKTOP });

  for (const [reason, copy] of DROP_NOTES) {
    test(`shows the ${reason} note in the sender's thread`, async ({ page, request }) => {
      const errors = collectPageErrors(page);
      pushDrop(await open(page, request), reason);
      const note = page.locator('.turn-note');
      await expect(note).toHaveText(copy);
      await expect(note).toHaveAttribute('data-reason', reason);
      if (reason === 'hop_limit' || reason === 'wake_limit') {
        const live = page.locator('[aria-live="polite"]').filter({ hasText: copy });
        await expect(live).toHaveCount(1);
        await expect(note).not.toHaveAttribute('aria-live', /.*/);
      }
      await expectNoSeriousViolations(page, '.thread');
      expect(errors).toEqual([]);
    });
  }
}

async function heightOf(locator: Locator): Promise<number | undefined> {
  return (await locator.boundingBox())?.height;
}

async function expectInside(inner: Locator, outer: Locator): Promise<void> {
  const box = await inner.boundingBox();
  const frame = await outer.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
    (frame?.x ?? 0) + (frame?.width ?? 0),
  );
}

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth);
}

async function drawerTest(page: Page, request: APIRequestContext): Promise<void> {
  const errors = collectPageErrors(page);
  const opened = await open(page, request);
  await page.getByRole('button', { name: 'Open agent list' }).click();
  const drawer = page.getByRole('dialog', { name: 'Agents' });
  await expect(drawer).toBeVisible();
  const before = await heightOf(row(page));
  expect(before).toBeGreaterThan(0);
  startWork(opened);
  await expect(row(page)).toContainText(STATUS_TEXT);
  expect(await heightOf(row(page))).toBe(before);
  await expectInside(row(page), drawer);
  await expectNoSeriousViolations(page, '.rail-drawer');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  expect(await heightOf(page.locator('.chat-header'))).toBe(HEADER_HEIGHT);
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
}

test.describe('working for status', statusTests);
test.describe('loop-guard note', noteTests);

for (const width of PHONE_WIDTHS) {
  test.describe(`drawer at ${String(width)}px`, () => {
    test.use({ viewport: { width, height: PHONE_HEIGHT } });
    test('the working row keeps its height and the page does not overflow', async ({
      page,
      request,
    }) => {
      await drawerTest(page, request);
    });
  });
}
