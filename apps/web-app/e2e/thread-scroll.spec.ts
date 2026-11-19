import { expect, test } from '@playwright/test';
import { collectPageErrors } from './support/a11y';
import {
  distanceFromBottom,
  openLongThread,
  PIN_PX,
  pushReply,
  scrollTo,
  threadRegion,
} from './support/long-thread';
import { MOCK_URL } from './support/visual';

/** Debounce before the count is announced (ANNOUNCE_DEBOUNCE_MS in src/chat/useThreadScroll.ts). */
const ANNOUNCE_DEBOUNCE_MS = 1000;

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

test.describe('thread scroll position', () => {
  test('opens at the latest message', async ({ page, request }) => {
    const errors = collectPageErrors(page);
    await openLongThread(page, request);
    const region = threadRegion(page);
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
    await expect(region.getByText('Answer 20: the rollout is on track.')).toBeInViewport();
    await expect(page.getByRole('button', { name: /^Jump to (?:latest|\d)/ })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('is a labelled, focusable region', async ({ page, request }) => {
    await openLongThread(page, request);
    const region = threadRegion(page);
    await expect(region).toHaveAttribute('tabindex', '0');
    await region.focus();
    await expect(region).toBeFocused();
  });

  test('shows a divider for each calendar day', async ({ page, request }) => {
    await openLongThread(page, request);
    const days = threadRegion(page).locator('.thread-day time');
    await expect(days).toHaveCount(3);
    await expect(days.nth(0)).toHaveText(/^\w{3}, Mar 2$/);
    await expect(days.nth(1)).toHaveText('Yesterday');
    await expect(days.nth(2)).toHaveText('Today');
  });

  test('follows a new reply while at the bottom', async ({ page, request }) => {
    const push = await openLongThread(page, request);
    const region = threadRegion(page);
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
    pushReply(push, 1);
    await expect(region.getByText('Live reply 1')).toBeInViewport();
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
    await expect(page.getByRole('button', { name: /^Jump to (?:latest|\d)/ })).toHaveCount(0);
  });
});

test.describe('thread scrolled up', () => {
  test('holds still and counts new replies in a pill', async ({ page, request }) => {
    const push = await openLongThread(page, request);
    const region = threadRegion(page);
    await scrollTo(region, 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    const pill = page.getByRole('button', { name: 'Jump to 1 new message' });
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('1 new message');
    expect(await region.evaluate((el) => el.scrollTop)).toBe(0);
    pushReply(push, 2);
    await expect(page.getByRole('button', { name: 'Jump to 2 new messages' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
  });

  test('announces the count politely after a pause', async ({ page, request }) => {
    await page.clock.install();
    const push = await openLongThread(page, request);
    await scrollTo(threadRegion(page), 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    const live = page.locator('.thread [aria-live="polite"]');
    await expect(page.getByRole('button', { name: 'Jump to 1 new message' })).toBeVisible();
    await page.clock.runFor(ANNOUNCE_DEBOUNCE_MS);
    await expect(live).toHaveText('1 new message');
  });

  test('the pill jumps to the latest reply and returns focus to the composer', async ({
    page,
    request,
  }) => {
    const push = await openLongThread(page, request);
    const region = threadRegion(page);
    await scrollTo(region, 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    await page.getByRole('button', { name: 'Jump to 1 new message' }).click();
    await expect(region.getByText('Live reply 1')).toBeInViewport();
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
    await expect(page.getByRole('button', { name: /^Jump to (?:latest|\d)/ })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
  });

  test('Jump to latest appears far from the bottom and clears when back', async ({
    page,
    request,
  }) => {
    await openLongThread(page, request);
    const region = threadRegion(page);
    await scrollTo(region, 0);
    const latest = page.getByRole('button', { name: 'Jump to latest' });
    await expect(latest).toBeVisible();
    await latest.click();
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
    await expect(latest).toHaveCount(0);
  });

  test('scrolling back down clears the count', async ({ page, request }) => {
    const push = await openLongThread(page, request);
    const region = threadRegion(page);
    await scrollTo(region, 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    await expect(page.getByRole('button', { name: 'Jump to 1 new message' })).toBeVisible();
    await scrollTo(region, Number.MAX_SAFE_INTEGER);
    await expect(page.getByRole('button', { name: /^Jump to (?:latest|\d)/ })).toHaveCount(0);
  });

  test('sending a message always scrolls to it', async ({ page, request }) => {
    await page.route('**/v1/messages', (route) =>
      route.fulfill({ status: 202, json: { eventId: 'ev-sent' } }),
    );
    await openLongThread(page, request);
    const region = threadRegion(page);
    await scrollTo(region, 0);
    const box = page.getByRole('textbox', { name: 'Message' });
    await box.fill('my own message');
    await box.press('Enter');
    await expect(region.getByText('my own message')).toBeInViewport();
    await expect.poll(() => distanceFromBottom(region)).toBeLessThanOrEqual(PIN_PX);
  });
});
