import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  collectPageErrors,
  expectNoSeriousViolations,
  signInWithStream,
  type PushEvent,
} from './support/a11y';

const THREAD_ROOT = '.thread';
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const REPLY_AT = '2026-03-04T09:15:00.000Z';
const REPLY_TEXT = 'Restart it with `npm start`, then:\n```\nnpm run check\n```\nDone.';
const SCHEMES = ['light', 'dark'] as const;
const DOT_COUNT = 3;
const LONG_RUN = 200;
const ONE_HOUR_MS = 3_600_000;
const SECOND_TURN = 2;
const AGENT_BUBBLE = '.turn-agent:not(.turn-streaming) .turn-bubble';

type Scheme = (typeof SCHEMES)[number];

interface Harness {
  push: PushEvent;
  threadId: () => string;
  posts: string[];
  failSends: (fail: boolean) => void;
}

/** Stubs POST /v1/messages (recording texts) and opens the app with a controllable stream. */
async function open(page: Page): Promise<Harness> {
  const posts: string[] = [];
  let threadId = '';
  let fail = false;
  await page.route('**/v1/messages', async (route) => {
    const body = route.request().postDataJSON() as { threadId: string; text: string };
    threadId = body.threadId;
    posts.push(body.text);
    if (fail) await route.fulfill({ status: 500, json: { code: 'internal' } });
    else await route.fulfill({ status: 202, json: { eventId: `ev-${String(posts.length)}` } });
  });
  const push = await signInWithStream(page);
  return {
    push,
    posts,
    threadId: () => threadId,
    failSends: (value) => {
      fail = value;
    },
  };
}

async function send(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

/** Resolves a theme token to the colour the browser computes for it. */
function token(page: Page, name: string, property: 'background-color' | 'color'): Promise<string> {
  return page.evaluate(
    ([variable, prop]) => {
      const probe = document.createElement('div');
      probe.style.setProperty(prop, `var(${variable})`);
      document.body.append(probe);
      const value = getComputedStyle(probe).getPropertyValue(prop);
      probe.remove();
      return value;
    },
    [name, property] as const,
  );
}

function css(locator: Locator, property: string): Promise<string> {
  return locator.evaluate((node, prop) => getComputedStyle(node).getPropertyValue(prop), property);
}

async function expectTokenBackground(page: Page, bubble: Locator, name: string): Promise<void> {
  expect(await css(bubble, 'background-color')).toBe(await token(page, name, 'background-color'));
}

function reply(id: string, threadId: string, text: string, taskId?: string) {
  return {
    id,
    type: 'agent.reply',
    occurred_at: REPLY_AT,
    payload: { threadId, text, agentId: 'unknown-agent', ...(taskId ? { taskId } : {}) },
  };
}

function taskEvent(type: string, threadId: string, taskId: string, error?: string) {
  return {
    id: `${type}-${taskId}`,
    type,
    payload: { threadId, taskId, ...(error ? { error } : {}) },
  };
}

function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
}

/** The right edge of a locator's box. */
async function rightEdge(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  return (box?.x ?? 0) + (box?.width ?? 0);
}

function bubbleTests(): void {
  test('user and agent turns use the bubble tokens and align to opposite sides', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await send(page, 'Hello there');
    const mine = page.locator('.turn-user .turn-bubble');
    await expect(mine).toContainText('Hello there');
    await expectTokenBackground(page, mine, '--color-bubble-user');
    expect(await css(mine, 'color')).toBe(await token(page, '--color-bubble-user-text', 'color'));
    app.push(reply('reply-1', app.threadId(), REPLY_TEXT));
    const theirs = page.locator(AGENT_BUBBLE);
    await expect(theirs).toContainText('Restart it with');
    await expectTokenBackground(page, theirs, '--color-bubble-agent');
    expect(await rightEdge(mine)).toBeGreaterThan(await rightEdge(theirs));
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });
}

function contentTests(): void {
  test('agent bubbles show the author, time and code formatting', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await send(page, 'Hello there');
    app.push(reply('reply-1', app.threadId(), REPLY_TEXT));
    const theirs = page.locator(AGENT_BUBBLE);
    await expect(theirs.locator('.turn-code-inline')).toHaveText('npm start');
    await expect(theirs.locator('pre.turn-code')).toContainText('npm run check');
    await expect(page.locator('.turn-agent .turn-time')).toHaveAttribute('datetime', REPLY_AT);
    await expect(page.locator('.turn-agent .turn-author')).toContainText('Agent');
    expect(errors).toEqual([]);
  });
}

function streamingTests(): void {
  test('shows the typing bubble while a task runs and drops it on the reply', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await send(page, 'Work on it');
    await expect(page.locator('.turn-user')).toHaveCount(1);
    app.push(taskEvent('task.created', app.threadId(), 't-1'));
    const typing = page.locator('.turn-streaming');
    await expect(typing).toBeVisible();
    await expect(typing.locator('.turn-dot')).toHaveCount(DOT_COUNT);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    app.push(reply('reply-2', app.threadId(), 'All done.', 't-1'));
    await expect(page.locator(AGENT_BUBBLE)).toContainText('All done.');
    await expect(typing).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function errorTests(): void {
  test('a failed send shows an alert bubble whose Retry resends the same text', async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    app.failSends(true);
    await send(page, 'Please try');
    const alert = page.locator('.turn-error');
    await expect(alert.getByRole('alert')).toContainText('Error:');
    await expectNoSeriousViolations(page, THREAD_ROOT);
    app.failSends(false);
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => app.posts).toEqual(['Please try', 'Please try']);
    await expect(page.locator('.turn-user')).toHaveCount(SECOND_TURN);
    expect(errors).toEqual([]);
  });
}

function taskErrorTests(): void {
  test('a failed task shows a failure card, never the raw reason', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await send(page, 'Break it');
    await expect(page.locator('.turn-user')).toHaveCount(1);
    app.push(taskEvent('task.created', app.threadId(), 't-2'));
    app.push(taskEvent('task.failed', app.threadId(), 't-2', 'tool crashed'));
    const card = page.locator('.turn-failure .failure-card');
    await expect(card).toContainText(/Something went wrong and @\S+ stopped\./);
    await expect(card).not.toContainText('tool crashed');
    await expect(page.locator('.turn-streaming')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

function pendingApproval(threadId: string) {
  return {
    id: 'ap-1',
    taskId: 't-9',
    agentId: 'unknown-agent',
    threadId,
    action: { toolRef: 'email.send', destination: 'ops@example.com', arguments: {} },
    riskClass: 'write_irreversible',
    actionHash: 'hash',
    status: 'pending',
    expiresAt: new Date(Date.now() + ONE_HOUR_MS).toISOString(),
    decidedAt: null,
  };
}

function approvalTests(): void {
  test('a pending approval renders as a highlighted card in the thread', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await page.route('**/v1/approvals?*', (route) =>
      route.fulfill({ json: { approvals: [pendingApproval(app.threadId())], nextAfter: null } }),
    );
    await send(page, 'Mail ops');
    await expect(page.locator('.turn-user')).toHaveCount(1);
    app.push({ id: 'appr-1', type: 'approval.requested', payload: { threadId: app.threadId() } });
    const card = page.locator('.approval-pending');
    await expect(card).toContainText('Needs your approval');
    await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(page.locator('.turn-approval')).toHaveCount(1);
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });
}

function mobileTests(): void {
  test.use({ viewport: MOBILE_VIEWPORT });

  test('long unbroken text wraps inside the bubble without horizontal scroll', async ({ page }) => {
    const errors = collectPageErrors(page);
    const app = await open(page);
    await send(page, 'x'.repeat(LONG_RUN));
    await expect(page.locator('.turn-user')).toHaveCount(1);
    const long = 'y'.repeat(LONG_RUN);
    app.push(reply('reply-3', app.threadId(), `${long}\n\`\`\`\n${long}\n\`\`\``));
    await expect(page.locator('.turn-agent:not(.turn-streaming)')).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    expect(await rightEdge(page.locator('.turn-user .turn-bubble'))).toBeLessThanOrEqual(
      MOBILE_VIEWPORT.width,
    );
    expect(errors).toEqual([]);
  });
}

function inScheme(scheme: Scheme): void {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
  });
  test.describe('bubbles', bubbleTests);
  test.describe('streaming', streamingTests);
  test.describe('content', contentTests);
  test.describe('errors', errorTests);
  test.describe('task errors', taskErrorTests);
  test.describe('approval', approvalTests);
}

for (const scheme of SCHEMES) {
  test.describe(`message bubbles (${scheme})`, () => inScheme(scheme));
}
test.describe('message bubbles (mobile)', mobileTests);
