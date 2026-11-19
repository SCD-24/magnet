import { expect, test, type Page } from '@playwright/test';
import { openLongThread, pushReply, scrollTo, threadRegion } from './support/long-thread';
import { expectScreen, MOCK_URL, useFixedClock } from './support/visual';

// The visual projects pin the time zone, locale and reduced motion; the clock is frozen here.
useFixedClock();

test.afterEach(async ({ request }) => {
  await request.post(`${MOCK_URL}/__mock/reset`);
});

/** Waits until every agent reply shows rendered markdown, not the plain-text fallback. */
async function repliesRendered(page: Page): Promise<void> {
  const replies = threadRegion(page).locator('.turn-agent');
  await expect(replies.first()).toBeAttached();
  await expect(replies.filter({ hasNot: page.locator('.md') })).toHaveCount(0);
}

test.describe('thread scroll snapshots', () => {
  test('thread-scroll-latest', async ({ page, request }) => {
    await openLongThread(page, request);
    await repliesRendered(page);
    await expect(
      threadRegion(page).getByText('Answer 20: the rollout is on track.'),
    ).toBeInViewport();
    await expectScreen(page, 'thread-scroll-latest');
  });

  test('thread-scroll-up-latest-button', async ({ page, request }) => {
    await openLongThread(page, request);
    await repliesRendered(page);
    await scrollTo(threadRegion(page), 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    await expectScreen(page, 'thread-scroll-up-latest-button');
  });

  test('thread-scroll-up-pill', async ({ page, request }) => {
    const push = await openLongThread(page, request);
    await repliesRendered(page);
    await scrollTo(threadRegion(page), 0);
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    pushReply(push, 1);
    await expect(page.getByRole('button', { name: 'Jump to 1 new message' })).toBeVisible();
    await expectScreen(page, 'thread-scroll-up-pill');
  });
});
