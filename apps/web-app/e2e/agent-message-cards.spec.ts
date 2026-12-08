import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectPageErrors, expectNoSeriousViolations } from './support/a11y';
import {
  RECIPIENT,
  RECIPIENT_ID,
  ROOT_TEXT,
  SENDER,
  SENDER_ID,
  chainFixture,
  item,
  openAgentMessageApp,
} from './support/agent-messages';

const THREAD_ROOT = '.thread';
const SCHEMES = ['light', 'dark'] as const;
const VISIBLE_REPLIES = 2;
const AVATARS_PER_HEADER = 2;
const CHAIN_CARDS = 2;
const FIRST_CARD = 0;
const SECOND_CARD = 1;
const ONE_CARD = 1;
const SENDER_THREAD_ID = 'e2e-sender-thread';

function cards(page: Page): Locator {
  return page.locator('.agent-message-card');
}

function repliesOf(card: Locator): Locator {
  return card.getByRole('list', { name: 'Replies' }).getByRole('listitem');
}

async function openWithChain(page: Page, request: Parameters<typeof openAgentMessageApp>[1]) {
  const app = await openAgentMessageApp(page, request);
  app.deliver(chainFixture());
  await expect(cards(page)).toHaveCount(CHAIN_CARDS);
  return app;
}

function groupingTest(): void {
  test('groups a correlation id into one card with the verb, logos and a collapsed chain', async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    await openWithChain(page, request);
    const chain = cards(page).nth(FIRST_CARD);
    const header = chain.locator('.agent-message-header').first();
    await expect(header).toContainText(`${SENDER} delegated to ${RECIPIENT}`);
    await expect(header.locator('svg.agent-avatar')).toHaveCount(AVATARS_PER_HEADER);
    await expect(repliesOf(chain)).toHaveCount(VISIBLE_REPLIES);
    await expect(chain.getByRole('button', { name: 'Show 1 more reply' })).toBeVisible();
    await expect(cards(page).nth(SECOND_CARD).locator('.agent-message-header')).toContainText(
      `${SENDER} handed off to ${RECIPIENT}`,
    );
    await expectNoSeriousViolations(page, THREAD_ROOT);
    expect(errors).toEqual([]);
  });
}

function clampTest(): void {
  test('clamps a long body to three lines and toggles Show more', async ({ page, request }) => {
    await openWithChain(page, request);
    const chain = cards(page).nth(FIRST_CARD);
    const body = chain.locator('.agent-message-text').first();
    await expect(body).toHaveText(ROOT_TEXT);
    const more = chain.getByRole('button', { name: 'Show more' });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    const clamped = (await body.boundingBox())?.height ?? 0;
    await more.click();
    const less = chain.getByRole('button', { name: 'Show less' });
    await expect(less).toHaveAttribute('aria-expanded', 'true');
    expect((await body.boundingBox())?.height ?? 0).toBeGreaterThan(clamped);
    await less.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
  });
}

function repliesTest(): void {
  test('expands and collapses the replies past the second', async ({ page, request }) => {
    await openWithChain(page, request);
    const chain = cards(page).nth(FIRST_CARD);
    const toggle = chain.getByRole('button', { name: 'Show 1 more reply' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(repliesOf(chain)).toHaveCount(VISIBLE_REPLIES + 1);
    const hide = chain.getByRole('button', { name: 'Hide replies' });
    await expect(hide).toHaveAttribute('aria-expanded', 'true');
    await hide.click();
    await expect(repliesOf(chain)).toHaveCount(VISIBLE_REPLIES);
  });
}

function linkTest(): void {
  test("'View @sender's chat' opens the sender's conversation at its thread", async ({
    page,
    request,
  }) => {
    const errors = collectPageErrors(page);
    const app = await openAgentMessageApp(page, request);
    // The open agent is the recipient; the sender's task ran in its own, different thread.
    const delegation = {
      ...item(app.threadId, {
        id: 'msg-01',
        correlation: 'chain-1',
        hop: 0,
        from: RECIPIENT_ID,
        to: SENDER_ID,
        text: ROOT_TEXT,
      }),
      sender_thread_id: SENDER_THREAD_ID,
    };
    const threads: string[] = [];
    await page.route('**/v1/threads/*/events*', (route) => {
      threads.push(route.request().url());
      return route.fulfill({ json: { events: [delegation], prevBefore: null, openTasks: [] } });
    });
    app.push(delegation as never);
    await expect(cards(page)).toHaveCount(ONE_CARD);
    await cards(page)
      .getByRole('button', { name: `View ${RECIPIENT}'s chat` })
      .click();
    await expect(
      page.getByRole('region', { name: `Conversation with ${RECIPIENT}` }),
    ).toBeVisible();
    await expect
      .poll(() => threads.some((url) => url.includes(`/${SENDER_THREAD_ID}/`)))
      .toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const scheme of SCHEMES) {
  test.describe(`agent message cards (${scheme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });
    test.describe('grouping', groupingTest);
    test.describe('clamp', clampTest);
    test.describe('replies', repliesTest);
    test.describe('chat link', linkTest);
  });
}
