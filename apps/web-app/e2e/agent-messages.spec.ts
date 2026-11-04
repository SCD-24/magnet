import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import { MOCK_URL } from './support/visual';
import {
  RECIPIENT,
  RECIPIENT_ID,
  ROOT_TEXT,
  SENDER,
  SENDER_ID,
  item,
  openAgentMessageApp,
  type AgentMessageFixture,
} from './support/agent-messages';

type Request = Parameters<typeof openAgentMessageApp>[1];
type Opened = Awaited<ReturnType<typeof open>>;

const THREAD_ROOT = '.thread';
const CARD = '.turn-agent-message';
const HEADER = '.agent-message-header';
const BODY = '.agent-message-text';
const MORE = '.agent-message-more';
const SCHEMES = ['light', 'dark'] as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const LONG_LENGTH = 16_384;
const ONE = 1;
const TWO = 2;
const THREE = 3;
const REPLY_AT = '2026-03-04T09:15:00.000Z';
const CLAMPED = /agent-message-clamped/;
const CHAT_LINK = /^View .* chat$/;
const SENDER_THREAD_ID = 'e2e-sender-thread';
const OFFER = /agent.to.agent|(message|send|forward|delegate|hand off).*(another|other|an) agent/i;

function cards(page: Page): Locator {
  return page.locator(CARD);
}

function message(
  id: string,
  text: string,
  extra: Partial<AgentMessageFixture> = {},
): AgentMessageFixture {
  return {
    id,
    correlation: `corr-${id}`,
    hop: 0,
    kind: 'delegation',
    from: SENDER_ID,
    to: RECIPIENT_ID,
    text,
    ...extra,
  };
}

function reply(id: string, threadId: string, text: string) {
  return {
    id,
    type: 'agent.reply',
    occurred_at: REPLY_AT,
    payload: { threadId, text, agentId: SENDER_ID },
  };
}

function conversation(page: Page, handle: string): Locator {
  return page.getByRole('region', { name: `Conversation with ${handle}` });
}

/** Opens triage-bot's conversation with a live stream; logs page errors and dialogs. */
async function open(page: Page, request: Request) {
  const errors = collectPageErrors(page);
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const app = await openAgentMessageApp(page, request);
  return { app, errors, dialogs, page };
}

/**
 * Seeds the mock's thread history, delivers one live message from the second agent to the open
 * agent, with its own sender thread, to reach the sender link and opens the sender's chat, which
 * loads that history.
 */
async function openHistory(page: Page, request: Request, seeds: Record<string, unknown>[]) {
  const opened = await open(page, request);
  const seeded = await request.post(`${MOCK_URL}/__mock/seed`, { data: { agentMessages: seeds } });
  expect(seeded.ok()).toBe(true);
  const trigger = message('trigger-1', 'Please take a look.', {
    from: RECIPIENT_ID,
    to: SENDER_ID,
  });
  opened.app.push({
    ...item(opened.app.threadId, trigger),
    sender_thread_id: SENDER_THREAD_ID,
  } as never);
  await expect(cards(page)).toHaveCount(ONE);
  await cards(page).getByRole('button', { name: CHAT_LINK }).click();
  await expect(conversation(page, RECIPIENT)).toBeVisible();
  return opened;
}

async function checkHistory({ page, request }: { page: Page; request: Request }): Promise<void> {
  const seed = {
    id: 'hist-1',
    hop: 0,
    kind: 'delegation',
    sender_agent_id: SENDER_ID,
    recipient_agent_id: RECIPIENT_ID,
  };
  const { errors } = await openHistory(page, request, [seed]);
  await expect(cards(page)).toHaveCount(ONE);
  await expect(cards(page).locator(HEADER)).toContainText(`${SENDER} delegated to ${RECIPIENT}`);
  await expect(cards(page).locator(BODY)).toHaveText('Can you summarise the open invoices?');
  await expect(cards(page).locator(BODY)).toHaveClass(CLAMPED);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  expect(errors).toEqual([]);
}

async function checkLive({ app, errors, page }: Opened): Promise<void> {
  app.push(reply('reply-1', app.threadId, 'Before the message.'));
  const pushed = message('live-1', 'Handing this over.');
  app.deliver([pushed]);
  app.push(reply('reply-2', app.threadId, 'After the message.'));
  await expect(cards(page)).toHaveCount(ONE);
  const rows = page.locator('.thread-list > li:not(.turn-streaming):not(.thread-day)');
  await expect(rows).toHaveClass([/turn-user/, /turn-agent/, /turn-agent-message/, /turn-agent/]);
  app.deliver([pushed, pushed]);
  app.push(reply('reply-3', app.threadId, 'Barrier.'));
  await expect(page.locator('.turn-agent:not(.turn-streaming) .turn-bubble')).toHaveCount(THREE);
  await expect(cards(page)).toHaveCount(ONE);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  expect(errors).toEqual([]);
}

async function checkOrder({ app, errors, page }: Opened): Promise<void> {
  app.deliver([
    message('ord-02', 'Second.'),
    message('ord-03', 'Third.'),
    message('ord-01', 'First.'),
  ]);
  await expect(cards(page)).toHaveCount(THREE);
  await expect(cards(page).locator(BODY)).toHaveText(['First.', 'Second.', 'Third.']);
  expect(errors).toEqual([]);
}

async function checkScoping({ app, page }: Opened): Promise<void> {
  app.push(item('another-thread', message('other-1', 'Not for this thread.')) as never);
  app.deliver([message('mine-1', 'For this thread.')]);
  await expect(cards(page)).toHaveCount(ONE);
  await expect(cards(page).locator(BODY)).toHaveText('For this thread.');
  const rail = page.getByRole('navigation', { name: 'Agents' });
  await rail.getByRole('button', { name: /second-bot/ }).click();
  await expect(conversation(page, RECIPIENT)).toBeVisible();
  app.deliver([message('mine-2', 'Late arrival for the old thread.')]);
  await expect(cards(page)).toHaveCount(0);
  await rail.getByRole('button', { name: /triage-bot/ }).click();
  await expect(conversation(page, SENDER)).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
}

async function expectToggled(toggle: Locator, body: Locator, expanded: boolean): Promise<void> {
  await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
  if (expanded) await expect(body).not.toHaveClass(CLAMPED);
  else await expect(body).toHaveClass(CLAMPED);
}

async function checkToggle({ app, errors, page }: Opened): Promise<void> {
  app.deliver([message('long-1', ROOT_TEXT)]);
  const body = cards(page).locator(BODY);
  const toggle = cards(page).locator(MORE);
  await expectToggled(toggle, body, false);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expectToggled(toggle, body, true);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  await page.keyboard.press('Space');
  await expectToggled(toggle, body, false);
  await toggle.click();
  await expectToggled(toggle, body, true);
  await expect(body).toHaveText(ROOT_TEXT);
  await toggle.click();
  await expectToggled(toggle, body, false);
  expect(errors).toEqual([]);
}

async function checkName({ app, page }: Opened): Promise<void> {
  app.deliver([message('named-1', 'Hello.')]);
  await expect(cards(page).locator(HEADER)).toContainText(
    `Agent message: ${SENDER} delegated to ${RECIPIENT}`,
  );
}

async function checkHostile({ page, request }: { page: Page; request: Request }): Promise<void> {
  const seed = {
    fixture: 'history-item-hostile.json',
    id: 'hostile-1',
    sender_agent_id: SENDER_ID,
    recipient_agent_id: RECIPIENT_ID,
  };
  const { errors, dialogs } = await openHistory(page, request, [seed]);
  const text = cards(page).locator(BODY);
  await expect(cards(page)).toHaveCount(ONE);
  await expect(text).toContainText('<script>alert(1)</script>');
  await expect(text).toContainText('<img src=x onerror=alert(1)>');
  await expect(text).toContainText('[x](javascript:alert(1))');
  await expect(text).toContainText('`code`');
  await expect(cards(page).locator('a, script')).toHaveCount(0);
  await expect(text.locator('*')).toHaveCount(0);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
}

async function checkUnknown({ app, errors, page }: Opened): Promise<void> {
  // Unknown senders carry a sender thread, so no link proves the unknown-sender guard. The
  // known sender's delegation (ghost-2) records the viewed thread as its sender thread, so it links.
  const withThread = (m: AgentMessageFixture) =>
    ({ ...item(app.threadId, m), sender_thread_id: SENDER_THREAD_ID }) as never;
  app.push(withThread(message('ghost-1', 'From nowhere.', { from: 'deleted-agent' })));
  app.deliver([message('ghost-2', 'To nowhere.', { to: 'deleted-agent' })]);
  app.push(withThread(message('ghost-3', 'Both gone.', { from: 'gone-1', to: 'gone-2' })));
  const headers = cards(page).locator(HEADER);
  await expect(headers).toHaveCount(THREE);
  await expect(headers.nth(0)).toContainText(`an agent delegated to ${RECIPIENT}`);
  await expect(headers.nth(ONE)).toContainText(`${SENDER} delegated to an agent`);
  await expect(headers.nth(TWO)).toContainText('an agent delegated to an agent');
  await expect(cards(page).getByRole('button', { name: CHAT_LINK })).toHaveCount(ONE);
  await expect(cards(page).nth(ONE).getByRole('button', { name: CHAT_LINK })).toHaveCount(ONE);
  expect(errors).toEqual([]);
}

async function checkLabels({ app, errors, page }: Opened): Promise<void> {
  const back = { from: RECIPIENT_ID, to: SENDER_ID };
  app.deliver([
    message('lab-1', 'Reply text.', { ...back, hop: 2, kind: 'message', in_reply_to: 'lab-0' }),
    message('lab-2', 'Result text.', {
      ...back,
      hop: 1,
      kind: 'delegation_result',
      in_reply_to: 'lab-0',
    }),
    message('lab-3', 'Plain text.', { kind: undefined }),
  ]);
  const headers = cards(page).locator(HEADER);
  await expect(headers).toHaveCount(THREE);
  await expect(headers.nth(0)).toContainText(`${RECIPIENT} replied to ${SENDER}`);
  await expect(headers.nth(0)).not.toContainText('handed off');
  await expect(headers.nth(ONE)).toContainText(`Result from ${RECIPIENT}`);
  await expect(headers.nth(TWO)).toContainText(`${SENDER} messaged ${RECIPIENT}`);
  await expectNoSeriousViolations(page, THREAD_ROOT);
  expect(errors).toEqual([]);
}

async function checkNoSend({ app, page }: Opened): Promise<void> {
  app.deliver([message('quiet-1', 'Hello.')]);
  await expect(cards(page)).toHaveCount(ONE);
  await expect(page.getByRole('textbox')).toHaveCount(ONE);
  await expect(page.locator('.composer button')).toHaveCount(TWO);
  await expect(page.getByRole('button', { name: OFFER })).toHaveCount(0);
  await page.getByRole('button', { name: 'Agent details' }).click();
  await expect(page.getByRole('button', { name: OFFER })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: OFFER })).toHaveCount(0);
}

async function checkWide({ app, errors, page }: Opened): Promise<void> {
  app.deliver([message('wide-1', 'w'.repeat(LONG_LENGTH))]);
  const toggle = cards(page).locator(MORE);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(0);
  const box = await cards(page).locator(BODY).boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(MOBILE_VIEWPORT.width);
  expect(errors).toEqual([]);
}

function scenarios(): void {
  test('history renders exactly one collapsed row per message', checkHistory);
  test('a pushed message appends one row between the bubbles, once per id', async ({
    page,
    request,
  }) => checkLive(await open(page, request)));
  test('items pushed out of arrival order render in id order', async ({ page, request }) =>
    checkOrder(await open(page, request)));
  test('an item for another thread is not rendered and agents keep their own rows', async ({
    page,
    request,
  }) => checkScoping(await open(page, request)));
}

function accessibility(): void {
  test('Enter, Space and click toggle the text, and axe finds nothing', async ({ page, request }) =>
    checkToggle(await open(page, request)));
  test('a reply, a result and a plain message each read with their own label', async ({
    page,
    request,
  }) => checkLabels(await open(page, request)));
  test('the header names both agents for assistive technology', async ({ page, request }) =>
    checkName(await open(page, request)));
  test('nothing offers to send an agent-to-agent message', async ({ page, request }) =>
    checkNoSend(await open(page, request)));
}

function untrusted(): void {
  test('hostile text renders literally with no markup, dialog or error', checkHostile);
  test('an unknown sender or recipient reads as an agent', async ({ page, request }) =>
    checkUnknown(await open(page, request)));
}

function mobile(): void {
  test.use({ viewport: MOBILE_VIEWPORT });
  test('16 KiB of unbroken text expands without horizontal overflow', async ({ page, request }) =>
    checkWide(await open(page, request)));
}

for (const scheme of SCHEMES) {
  test.describe(`agent message rows (${scheme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });
    test.describe('thread', scenarios);
    test.describe('accessibility', accessibility);
    test.describe('untrusted text', untrusted);
  });
}
test.describe('agent message rows (mobile)', mobile);
