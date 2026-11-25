import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';
import { ACCESS_TOKEN } from './mock/oidc';
import { collectPageErrors, expectNoSeriousViolations, signInWithStream } from './support/a11y';
import { openLongThread, pushReply, scrollTo, threadRegion } from './support/long-thread';
import { MOCK_URL } from './support/visual';

/** The long thread holds 40 messages: the latest page 30, one older page the first 10. */
const LATEST_MESSAGES = 30;
const ALL_MESSAGES = 40;
const ROOM_ID = 'e2e-room-launch';
const MESSAGES = '.turn-user, .turn-agent';
/** Sub-pixel rounding allowed when comparing positions. */
const TOLERANCE_PX = 1;

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

const loadButton = (region: Locator): Locator =>
  region.getByRole('button', { name: 'Load previous messages' });

async function topOf(item: Locator): Promise<number> {
  return item.evaluate((el) => el.getBoundingClientRect().top);
}

async function failNextHistory(request: APIRequestContext): Promise<void> {
  const data = { target: 'events', mode: 'fail-once' };
  expect((await request.post(`${MOCK_URL}/__mock/fault`, { data })).ok()).toBe(true);
}

test('loads the older messages while the view stays on the same message', async ({
  page,
  request,
}) => {
  const errors = collectPageErrors(page);
  const push = await openLongThread(page, request);
  const region = threadRegion(page);
  await expect(region.locator(MESSAGES)).toHaveCount(LATEST_MESSAGES);
  await scrollTo(region, 0);
  const first = region.getByText('Question 6: how is the rollout going?');
  const before = await topOf(first);
  await loadButton(region).focus();
  await page.keyboard.press('Enter');
  await expect(region.locator(MESSAGES)).toHaveCount(ALL_MESSAGES);
  expect(Math.abs((await topOf(first)) - before)).toBeLessThanOrEqual(TOLERANCE_PX);
  // The whole thread is loaded: the button goes and its focus moves to the history.
  await expect(loadButton(region)).toHaveCount(0);
  await expect(region).toBeFocused();
  await expect(page.getByRole('button', { name: /new message/ })).toHaveCount(0);
  await expect(region.locator('[aria-live="polite"]')).toHaveText('');
  await expect(region.locator('.thread-day time')).toHaveCount(3);
  // A live reply is still counted while the view is scrolled up.
  pushReply(push, 1);
  await expect(page.getByRole('button', { name: 'Jump to 1 new message' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('shows a failed load inline and loads on Retry', async ({ page, request }) => {
  await openLongThread(page, request);
  const region = threadRegion(page);
  await failNextHistory(request);
  await scrollTo(region, 0);
  await loadButton(region).click();
  await expect(region.getByRole('alert')).toHaveText('Could not load previous messages.');
  await expect(region.locator(MESSAGES)).toHaveCount(LATEST_MESSAGES);
  await expectNoSeriousViolations(page, '.chat');
  await region.getByRole('button', { name: 'Retry' }).click();
  await expect(region.locator(MESSAGES)).toHaveCount(ALL_MESSAGES);
  await expect(region.getByRole('alert')).toHaveCount(0);
});

test('offers the older messages of a room until its start', async ({ page, request }) => {
  expect((await request.post(`${MOCK_URL}/__mock/reset`)).ok()).toBe(true);
  for (let n = 1; n <= ALL_MESSAGES; n += 1) {
    const id = `e2e-history-${String(n).padStart(2, '0')}`;
    const payload = { threadId: ROOM_ID, text: `Room message ${String(n)}.` };
    const response = await request.post(`${MOCK_URL}/v1/__mock/rooms/${ROOM_ID}/events`, {
      data: { event: { id, type: 'message.received', payload } },
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
    });
    expect(response.ok()).toBe(true);
  }
  await signInWithStream(page);
  await page.getByRole('button', { name: /^Launch plan/ }).click();
  await expect(page.getByRole('region', { name: 'Room Launch plan' })).toBeVisible();
  const region = threadRegion(page);
  await expect(region.locator(MESSAGES)).toHaveCount(LATEST_MESSAGES);
  await loadButton(region).click();
  await expect(region.locator(MESSAGES)).toHaveCount(ALL_MESSAGES);
  await expect(loadButton(region)).toHaveCount(0);
});
