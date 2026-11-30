import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, signInWithStream, type PushEvent } from './support/a11y';
import { AGENT_HANDLE, MOCK_URL } from './support/visual';

const AGENT_ID = '01J0000000000000000000AGNT';
const USER_TURN = '.turn-user .turn-bubble';
const AGENT_TURN = '.turn-agent:not(.turn-streaming) .turn-bubble';

async function send(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

/**
 * Sends a message to the mock API (which stores it with a reply) and pushes that reply on the
 * live stream, as the platform would.
 */
async function converse(page: Page, push: PushEvent, text: string): Promise<void> {
  const posted = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().endsWith('/v1/messages'),
  );
  await send(page, text);
  const { threadId } = (await posted).postDataJSON() as { threadId: string };
  await expect(page.locator(USER_TURN)).toContainText(text);
  push({
    id: 'live-reply-1',
    type: 'agent.reply',
    occurred_at: '2026-03-04T09:30:00.000Z',
    payload: { threadId, text: `Echo: ${text}`, agentId: AGENT_ID },
  });
  await expect(page.locator(AGENT_TURN)).toContainText(`Echo: ${text}`);
}

test.describe('chat history survives a reload', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
    const seed = await request.post(`${MOCK_URL}/__mock/seed`, { data: { persistThreads: true } });
    expect(seed.ok()).toBe(true);
  });
  test.afterEach(async ({ request }) => {
    await request.post(`${MOCK_URL}/__mock/reset`);
  });

  test('reopens the same thread after page.reload()', async ({ page }) => {
    const errors = collectPageErrors(page);
    const push = await signInWithStream(page);
    await converse(page, push, 'hello there');
    await page.reload();
    await expect(page.locator('.chat-header-name')).toBeVisible();
    await expect(page.locator(USER_TURN)).toHaveCount(1);
    await expect(page.locator(USER_TURN)).toContainText('hello there');
    await expect(page.locator(AGENT_TURN)).toHaveCount(1);
    await expect(page.locator(AGENT_TURN)).toContainText('Echo: hello there');
    expect(errors).toEqual([]);
  });

  test('New chat starts an empty thread', async ({ page }) => {
    const errors = collectPageErrors(page);
    const push = await signInWithStream(page);
    await converse(page, push, 'first topic');
    // Exact: a reply's 'Fork from here' button also names a new chat.
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(page.getByRole('heading', { name: `@${AGENT_HANDLE} is ready` })).toBeVisible();
    await expect(page.locator(USER_TURN)).toHaveCount(0);
    await expect(page.locator(AGENT_TURN)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New chat' })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('a first visit with no past thread shows the empty chat', async ({ page }) => {
    await page.routeWebSocket(/\/v1\/stream/, () => undefined);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: `@${AGENT_HANDLE} is ready` })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New chat' })).toHaveCount(0);
  });
});
